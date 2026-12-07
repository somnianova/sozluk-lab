/**
 * @description data/staging.json dosyasındaki aday kelime gruplarını
 * staging_entries tablosuna yükler. Gerekli tabloyu ve relations.definition_id
 * sütununu yoksa oluşturur.
 *
 * Kullanım:  node scripts/import-staging.js          (tablo boşsa yükler)
 *            node scripts/import-staging.js --force  (bekleyenleri silip yeniden yükler)
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

async function main() {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    charset: 'utf8mb4'
  });

  // 1) Onay bekleyenler tablosu
  await db.query(`
    CREATE TABLE IF NOT EXISTS staging_entries (
      id INT PRIMARY KEY AUTO_INCREMENT,
      word VARCHAR(255) NOT NULL,
      part_of_speech VARCHAR(50),
      sense_label VARCHAR(20),
      synonyms TEXT,
      antonyms TEXT,
      status ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_status (status),
      INDEX idx_word (word)
    ) DEFAULT CHARSET=utf8mb4
  `);

  // 2) İlişkiyi anlam grubuna bağlamak için relations.definition_id (yoksa ekle)
  const [cols] = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'relations' AND COLUMN_NAME = 'definition_id'`,
    [process.env.DB_NAME]
  );
  if (!cols.length) {
    await db.query('ALTER TABLE relations ADD COLUMN definition_id INT NULL');
    console.log('relations.definition_id sütunu eklendi.');
  }

  // 3) Daha önce yüklenmiş mi?
  const [[{ n }]] = await db.query('SELECT COUNT(*) AS n FROM staging_entries');
  if (n > 0 && !process.argv.includes('--force')) {
    console.log(`staging_entries zaten ${n} kayıt içeriyor. Yeniden yüklemek için --force kullan.`);
    await db.end();
    return;
  }
  if (process.argv.includes('--force')) {
    await db.query("DELETE FROM staging_entries WHERE status = 'pending'");
  }

  // 4) Yükle
  const rows = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'staging.json'), 'utf8'));
  const BATCH = 1000;
  for (let i = 0; i < rows.length; i += BATCH) {
    const values = rows.slice(i, i + BATCH).map(r => [
      r.word, r.part_of_speech, r.sense_label,
      JSON.stringify(r.synonyms), JSON.stringify(r.antonyms)
    ]);
    await db.query(
      'INSERT INTO staging_entries (word, part_of_speech, sense_label, synonyms, antonyms) VALUES ?',
      [values]
    );
    process.stdout.write(`\r${Math.min(i + BATCH, rows.length)} / ${rows.length}`);
  }
  console.log('\nYükleme tamam.');
  await db.end();
}

main().catch(err => { console.error('Hata:', err.message); process.exit(1); });
