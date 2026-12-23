const express = require('express');
const path = require('path');
const crypto = require('crypto');
const cors = require('cors');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;
const BIRLESTIRME_MESAFESI_METRE = 10;
const OTURUM_SURESI_MS = 8 * 60 * 60 * 1000;
const MAX_DENEME = 5;
const KILIT_SURESI_MS = 15 * 60 * 1000;

const DATABASE_URL =
    process.env.DATABASE_URL ||
    'postgresql://neondb_owner:npg_WvVmQ2wBTK8u@ep-nameless-truth-bgdkwn0x-pooler.c-9.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require';
const ADMIN_SIFRE = process.env.ADMIN_SIFRE || '5454';

const GECERLI_DURUMLAR = ['Beklemede', 'İnceleniyor', 'Ekiplere İletildi', 'Onarıldı', 'Reddedildi'];
const GECERLI_KUSUR_TURLERI = [
    'Derin Çukur',
    'Çökmüş Rögar Kapağı',
    'Bozuk Asfalt Yaması',
    'Yol Çökmesi / Dalgalanma',
    'Mazgal Eksikliği'
];
const GECERLI_ONEMLER = ['Düşük', 'Orta', 'Yüksek (Acil)'];
const onemOnceligi = { 'Düşük': 1, 'Orta': 2, 'Yüksek (Acil)': 3 };

const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// Oturum ve deneme takibi (bellekte)
const oturumlar = new Map();          // token -> bitiş zamanı
const basarisizDenemeler = new Map(); // ip -> { sayi, kilitBitis }

function tokenUret() {
    const token = crypto.randomBytes(32).toString('hex');
    oturumlar.set(token, Date.now() + OTURUM_SURESI_MS);
    return token;
}

function tokenGecerliMi(token) {
    if (!token) return false;
    const bitis = oturumlar.get(token);
    if (!bitis) return false;
    if (Date.now() > bitis) {
        oturumlar.delete(token);
        return false;
    }
    return true;
}

function sifreDogrula(girilen) {
    if (typeof girilen !== 'string') return false;
    const a = Buffer.from(girilen);
    const b = Buffer.from(ADMIN_SIFRE);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

app.use(cors());
app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'public')));

function adminYetkiKontrol(req, res, next) {
    if (!tokenGecerliMi(req.headers['x-admin-token'])) {
        return res.status(401).json({ hata: 'Oturum geçersiz veya süresi dolmuş. Lütfen tekrar giriş yapın.' });
    }
    next();
}

// Admin giriş (5 hatalı denemeden sonra 15 dakika kilit)
app.post('/api/admin/giris', (req, res) => {
    const ip = req.ip;
    const kayit = basarisizDenemeler.get(ip) || { sayi: 0, kilitBitis: 0 };

    if (kayit.kilitBitis > Date.now()) {
        const kalanDk = Math.ceil((kayit.kilitBitis - Date.now()) / 60000);
        return res.status(429).json({ hata: `Çok fazla hatalı deneme. ${kalanDk} dakika sonra tekrar deneyin.` });
    }

    if (sifreDogrula(req.body && req.body.sifre)) {
        basarisizDenemeler.delete(ip);
        return res.json({ basarili: true, token: tokenUret() });
    }

    kayit.sayi += 1;
    if (kayit.sayi >= MAX_DENEME) {
        kayit.sayi = 0;
        kayit.kilitBitis = Date.now() + KILIT_SURESI_MS;
    }
    basarisizDenemeler.set(ip, kayit);
    return res.status(401).json({ basarili: false, hata: 'Hatalı admin şifresi.' });
});

// Admin çıkış
app.post('/api/admin/cikis', (req, res) => {
    oturumlar.delete(req.headers['x-admin-token']);
    res.json({ mesaj: 'Çıkış yapıldı.' });
});

// Tüm kayıtları GeoJSON olarak getir
app.get('/api/bildirimler', async (req, res) => {
    try {
        const sql = `
            SELECT json_build_object(
                'type', 'FeatureCollection',
                'features', COALESCE(json_agg(
                    json_build_object(
                        'type', 'Feature',
                        'id', id,
                        'geometry', ST_AsGeoJSON(geom)::json,
                        'properties', json_build_object(
                            'id', id,
                            'kusur_turu', kusur_turu,
                            'onem_seviyesi', onem_seviyesi,
                            'bildirim_sayisi', bildirim_sayisi,
                            'aciklama', aciklama,
                            'durum', durum,
                            'tarih', tarih,
                            'son_bildirim_tarihi', son_bildirim_tarihi
                        )
                    ) ORDER BY id ASC
                ), '[]'::json)
            ) AS geojson
            FROM yol_kusurlari;
        `;
        const { rows } = await pool.query(sql);
        res.json(rows[0].geojson);
    } catch (err) {
        console.error('GET /api/bildirimler hatası:', err);
        res.status(500).json({ hata: 'Kayıtlar okunamadı.' });
    }
});

// Yeni bildirim ekle veya 10 metre içindeki mevcut kayıtla birleştir
app.post('/api/bildirimler', async (req, res) => {
    const { enlem, boylam, kusur_turu, onem_seviyesi, aciklama } = req.body || {};
    const yeniLat = parseFloat(enlem);
    const yeniLng = parseFloat(boylam);
    const temizAciklama = typeof aciklama === 'string' ? aciklama.trim().slice(0, 500) : '';
    const onem = GECERLI_ONEMLER.includes(onem_seviyesi) ? onem_seviyesi : 'Orta';

    if (Number.isNaN(yeniLat) || Number.isNaN(yeniLng) || yeniLat < -90 || yeniLat > 90 || yeniLng < -180 || yeniLng > 180) {
        return res.status(400).json({ hata: 'Geçerli bir konum seçin.' });
    }
    if (!GECERLI_KUSUR_TURLERI.includes(kusur_turu)) {
        return res.status(400).json({ hata: 'Geçersiz kusur türü.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const simdi = new Date();

        const yakinSonuc = await client.query(`
            SELECT id, onem_seviyesi, bildirim_sayisi, aciklama,
                   ST_Distance(geom::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography) AS mesafe_m
            FROM yol_kusurlari
            WHERE ST_DWithin(geom::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)
            ORDER BY mesafe_m ASC
            LIMIT 1;
        `, [yeniLng, yeniLat, BIRLESTIRME_MESAFESI_METRE]);

        if (yakinSonuc.rows.length > 0) {
            const mevcut = yakinSonuc.rows[0];
            const yeniSayi = Number(mevcut.bildirim_sayisi || 1) + 1;
            const mesafeYuvarlak = Math.round(Number(mevcut.mesafe_m || 0));

            const gelenOncelik = onemOnceligi[onem] || 2;
            const mevcutOncelik = onemOnceligi[mevcut.onem_seviyesi] || 2;
            const yeniOnem = gelenOncelik > mevcutOncelik ? onem : mevcut.onem_seviyesi;

            let yeniAciklama = mevcut.aciklama || '';
            if (temizAciklama) {
                const not = `[+${yeniSayi}] ${temizAciklama}`;
                yeniAciklama = yeniAciklama ? `${yeniAciklama} | ${not}` : not;
            }

            await client.query(`
                UPDATE yol_kusurlari
                SET bildirim_sayisi = $1, onem_seviyesi = $2, aciklama = $3, son_bildirim_tarihi = $4
                WHERE id = $5;
            `, [yeniSayi, yeniOnem, yeniAciklama, simdi, mevcut.id]);

            await client.query('COMMIT');
            return res.status(200).json({
                birlesme: true,
                mesafe_metre: mesafeYuvarlak,
                mesaj: `Bu konumda zaten bir kayıt var (#${mevcut.id}, ${mesafeYuvarlak} m). Bildiriminiz ona eklendi. Toplam bildirim: ${yeniSayi}.`
            });
        }

        await client.query(`
            INSERT INTO yol_kusurlari
                (kusur_turu, onem_seviyesi, bildirim_sayisi, aciklama, durum, tarih, son_bildirim_tarihi, geom)
            VALUES
                ($1, $2, 1, $3, 'Beklemede', $4, $4, ST_SetSRID(ST_MakePoint($5, $6), 4326));
        `, [kusur_turu, onem, temizAciklama, simdi, yeniLng, yeniLat]);

        await client.query('COMMIT');
        return res.status(201).json({
            birlesme: false,
            mesaj: 'Bildiriminiz alındı. Teşekkür ederiz.'
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('POST /api/bildirimler hatası:', err);
        res.status(500).json({ hata: 'Kayıt veritabanına yazılamadı.' });
    } finally {
        client.release();
    }
});

// Admin: durum güncelle
app.patch('/api/bildirimler/:id', adminYetkiKontrol, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const { durum } = req.body || {};

    if (Number.isNaN(id) || !GECERLI_DURUMLAR.includes(durum)) {
        return res.status(400).json({ hata: 'Geçersiz kayıt ID veya durum.' });
    }

    try {
        const { rowCount } = await pool.query(
            'UPDATE yol_kusurlari SET durum = $1 WHERE id = $2',
            [durum, id]
        );
        if (rowCount === 0) return res.status(404).json({ hata: 'Kayıt bulunamadı.' });
        res.json({ mesaj: `#${id} numaralı kaydın durumu "${durum}" olarak güncellendi.` });
    } catch (err) {
        console.error('PATCH hatası:', err);
        res.status(500).json({ hata: 'Durum güncellenemedi.' });
    }
});

// Admin: kayıt sil
app.delete('/api/bildirimler/:id', adminYetkiKontrol, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) return res.status(400).json({ hata: 'Geçersiz kayıt ID.' });

    try {
        const { rowCount } = await pool.query('DELETE FROM yol_kusurlari WHERE id = $1', [id]);
        if (rowCount === 0) return res.status(404).json({ hata: 'Kayıt bulunamadı.' });
        res.json({ mesaj: `#${id} numaralı kayıt silindi.` });
    } catch (err) {
        console.error('DELETE hatası:', err);
        res.status(500).json({ hata: 'Kayıt silinemedi.' });
    }
});

app.listen(PORT, () => {
    console.log(`Sunucu ${PORT} portunda çalışıyor`);
});