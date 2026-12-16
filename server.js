const express = require('express');
const path = require('path');
const cors = require('cors');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;
const BIRLESTIRME_MESAFESI_METRE = 10;

const NEON_DATABASE_URL =
    process.env.DATABASE_URL ||
    'postgresql://neondb_owner:npg_WvVmQ2wBTK8u@ep-nameless-truth-bgdkwn0x-pooler.c-9.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require';

const pool = new Pool({
    connectionString: NEON_DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const onemOnceligi = {
    "Düşük": 1,
    "Orta": 2,
    "Yüksek (Acil)": 3
};

// Kayıtları PostGIS'ten GeoJSON formatında getir
app.get('/api/bildirimler', async (req, res) => {
    try {
        const sql = `
            SELECT json_build_object(
                'type', 'FeatureCollection',
                'name', 'yol_kusurlari',
                'crs', json_build_object(
                    'type', 'name',
                    'properties', json_build_object('name', 'urn:ogc:def:crs:OGC:1.3:CRS84')
                ),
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
        res.status(500).json({ hata: `DB Hatası (${err.code || 'ERR'}): ${err.message}` });
    }
});

// Yeni bildirim ekle veya 10 metre yarıçaptaki mevcut kayıtla birleştir
app.post('/api/bildirimler', async (req, res) => {
    const { enlem, boylam, kusur_turu, onem_seviyesi, aciklama } = req.body;
    const yeniLat = parseFloat(enlem);
    const yeniLng = parseFloat(boylam);

    if (Number.isNaN(yeniLat) || Number.isNaN(yeniLng) || !kusur_turu) {
        return res.status(400).json({ hata: 'Geçerli konum ve kusur türü zorunludur.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const simdi = new Date().toLocaleString('tr-TR');

        // 10 metre mesafedeki en yakın kaydı PostGIS ile bul
        const yakinSorgu = `
            SELECT id, kusur_turu, onem_seviyesi, bildirim_sayisi, aciklama, durum, tarih, son_bildirim_tarihi,
                   ST_Distance(
                       geom::geography,
                       ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography
                   ) AS mesafe_m
            FROM yol_kusurlari
            WHERE ST_DWithin(
                geom::geography,
                ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography,
                $3
            )
            ORDER BY mesafe_m ASC
            LIMIT 1;
        `;

        const yakinSonuc = await client.query(yakinSorgu, [
            yeniLng,
            yeniLat,
            BIRLESTIRME_MESAFESI_METRE
        ]);

        if (yakinSonuc.rows.length > 0) {
            const mevcut = yakinSonuc.rows[0];
            const yeniSayi = Number(mevcut.bildirim_sayisi || 1) + 1;
            const mesafeYuvarlak = Math.round(Number(mevcut.mesafe_m || 0));

            const gelenOncelik = onemOnceligi[onem_seviyesi] || 2;
            const mevcutOncelik = onemOnceligi[mevcut.onem_seviyesi] || 2;
            const yeniOnem = gelenOncelik > mevcutOncelik ? onem_seviyesi : mevcut.onem_seviyesi;

            let yeniAciklama = mevcut.aciklama || '';
            if (aciklama && aciklama.trim()) {
                const eklenecekNot = `[+${yeniSayi}] ${aciklama.trim()}`;
                yeniAciklama = yeniAciklama ? `${yeniAciklama} | ${eklenecekNot}` : eklenecekNot;
            }

            const guncelleSorgu = `
                UPDATE yol_kusurlari
                SET bildirim_sayisi = $1,
                    onem_seviyesi = $2,
                    aciklama = $3,
                    son_bildirim_tarihi = $4
                WHERE id = $5
                RETURNING id, bildirim_sayisi;
            `;

            await client.query(guncelleSorgu, [
                yeniSayi,
                yeniOnem,
                yeniAciklama,
                simdi,
                mevcut.id
            ]);

            await client.query('COMMIT');

            return res.status(200).json({
                birlesme: true,
                mesafe_metre: mesafeYuvarlak,
                mesaj: `Mevcut #${mevcut.id} kaydıyla birleştirildi (${mesafeYuvarlak} m). Bildiri sayısı: ${yeniSayi}`
            });
        }

        // 10 metre yakınında kayıt yoksa yeni nokta ekle
        const ekleSorgu = `
            INSERT INTO yol_kusurlari
                (kusur_turu, onem_seviyesi, bildirim_sayisi, aciklama, durum, tarih, son_bildirim_tarihi, geom)
            VALUES
                ($1, $2, 1, $3, 'İnceleniyor', $4, $4, ST_SetSRID(ST_MakePoint($5, $6), 4326))
            RETURNING id;
        `;

        await client.query(ekleSorgu, [
            kusur_turu,
            onem_seviyesi || 'Orta',
            aciklama ? aciklama.trim() : '',
            simdi,
            yeniLng,
            yeniLat
        ]);

        await client.query('COMMIT');

        return res.status(201).json({
            birlesme: false,
            mesaj: `Kayıt veritabanına eklendi (Bildiri sayısı: 1).`
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('POST /api/bildirimler hatası:', err);
        res.status(500).json({ hata: 'Kayıt veritabanına yazılamadı.' });
    } finally {
        client.release();
    }
});

app.listen(PORT, () => {
    console.log(`Sunucu çalışıyor: http://localhost:${PORT}`);
});
