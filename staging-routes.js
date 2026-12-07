/**
 * @description Onay bekleyen kelime grupları (staging_entries) için admin rotaları.
 * index.js içinde checkAdmin tanımlandıktan sonra:
 *   require('./staging-routes')(app, db, checkAdmin);
 */
module.exports = function stagingRoutes(app, db, checkAdmin) {
  const pdb = db.promise();

  const parseList = v => {
    try { return JSON.parse(v || '[]'); } catch (e) { return []; }
  };
  const cleanList = arr => [...new Set((Array.isArray(arr) ? arr : [])
    .map(x => String(x).trim().toLocaleLowerCase('tr'))
    .filter(x => x && x.length <= 255))];

  /**
   * @description GET /admin/staging?status=pending&page=1&q=...
   * Kelime bazında sayfalar (sayfa başına 10 kelime), her kelimenin gruplarıyla döner.
   */
  app.get('/admin/staging', checkAdmin, async (req, res) => {
    try {
      const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : 'pending';
      const page = Math.max(parseInt(req.query.page) || 1, 1);
      const limit = 10;
      const q = (req.query.q || '').trim();
      const where = 'status = ?' + (q ? ' AND word LIKE ?' : '');
      const params = q ? [status, q + '%'] : [status];

      const [[{ total }]] = await pdb.query(
        `SELECT COUNT(DISTINCT word) AS total FROM staging_entries WHERE ${where}`, params);
      const [words] = await pdb.query(
        `SELECT word FROM staging_entries WHERE ${where} GROUP BY word ORDER BY word LIMIT ? OFFSET ?`,
        [...params, limit, (page - 1) * limit]);

      let groups = [];
      if (words.length) {
        const [rows] = await pdb.query(
          'SELECT * FROM staging_entries WHERE status = ? AND word IN (?) ORDER BY word, id',
          [status, words.map(w => w.word)]);
        groups = rows.map(r => ({ ...r, synonyms: parseList(r.synonyms), antonyms: parseList(r.antonyms) }));
      }
      const [stats] = await pdb.query(
        'SELECT status, COUNT(*) AS n FROM staging_entries GROUP BY status');

      res.json({
        page, totalPages: Math.max(Math.ceil(total / limit), 1), totalWords: total,
        stats: Object.fromEntries(stats.map(s => [s.status, s.n])),
        words: words.map(w => ({ word: w.word, groups: groups.filter(g => g.word === w.word) }))
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Onay listesi alınamadı' });
    }
  });

  /**
   * @description POST /admin/staging/:id/approve
   * Body: { word, part_of_speech, sense_label, synonyms: [], antonyms: [] }
   * Kelimeyi (yoksa) oluşturur, boş tanımlı bir anlam (definition) ekler,
   * seçilen eş/zıt anlamlıları relations tablosuna bu anlama bağlı olarak yazar.
   */
  app.post('/admin/staging/:id/approve', checkAdmin, async (req, res) => {
    const word = String(req.body.word || '').trim().toLocaleLowerCase('tr');
    const pos = String(req.body.part_of_speech || '').trim() || null;
    const label = String(req.body.sense_label || '').trim().toLowerCase();
    const synonyms = cleanList(req.body.synonyms).filter(s => s !== word);
    const antonyms = cleanList(req.body.antonyms).filter(s => s !== word);
    const m = label.match(/^(\d{1,3})([a-z]{0,2})$/);
    if (!word || !m) return res.status(400).json({ error: 'Kelime ve geçerli bir anlam etiketi (ör. 1a) gerekli' });

    const conn = await pdb.getConnection();
    try {
      await conn.beginTransaction();

      const [[st]] = await conn.query(
        "SELECT id FROM staging_entries WHERE id = ? AND status = 'pending' FOR UPDATE", [req.params.id]);
      if (!st) { await conn.rollback(); return res.status(404).json({ error: 'Kayıt bulunamadı ya da zaten işlenmiş' }); }

      const getOrCreateWord = async w => {
        const [r] = await conn.query('SELECT id FROM words WHERE word = ? LIMIT 1', [w]);
        if (r.length) return r[0].id;
        const [ins] = await conn.query('INSERT INTO words (word) VALUES (?)', [w]);
        return ins.insertId;
      };

      const wordId = await getOrCreateWord(word);

      const [dup] = await conn.query(
        'SELECT id FROM definitions WHERE word_id = ? AND sense_label = ?', [wordId, label]);
      if (dup.length) {
        await conn.rollback();
        return res.status(409).json({ error: `"${word}" kelimesinde ${label} zaten var. Etiketi değiştir.` });
      }

      const [defIns] = await conn.query(
        `INSERT INTO definitions (word_id, definition_text, example_sentence, part_of_speech, sense_label, sense_number, sub_letter)
         VALUES (?, '', NULL, ?, ?, ?, ?)`,
        [wordId, pos, label, parseInt(m[1]), m[2] || null]);
      const defId = defIns.insertId;

      const link = async (other, type) => {
        const otherId = await getOrCreateWord(other);
        if (otherId === wordId) return;
        const [ex] = await conn.query(
          `SELECT id FROM relations WHERE relation_type = ?
           AND ((left_word_id = ? AND right_word_id = ?) OR (left_word_id = ? AND right_word_id = ?))`,
          [type, wordId, otherId, otherId, wordId]);
        if (ex.length) return;
        await conn.query(
          'INSERT INTO relations (left_word_id, right_word_id, relation_type, definition_id) VALUES (?, ?, ?, ?)',
          [wordId, otherId, type, defId]);
      };
      for (const s of synonyms) await link(s, 'synonym');
      for (const a of antonyms) await link(a, 'antonym');

      await conn.query("UPDATE staging_entries SET status = 'approved' WHERE id = ?", [req.params.id]);
      await conn.commit();
      res.json({ success: true, word_id: wordId, definition_id: defId });
    } catch (err) {
      await conn.rollback();
      console.error(err);
      res.status(500).json({ error: 'Onaylama sırasında hata oluştu' });
    } finally {
      conn.release();
    }
  });

  /** @description POST /admin/staging/:id/reject — tek grubu siler (reddeder). */
  app.post('/admin/staging/:id/reject', checkAdmin, async (req, res) => {
    try {
      const [r] = await pdb.query(
        "UPDATE staging_entries SET status = 'rejected' WHERE id = ? AND status = 'pending'", [req.params.id]);
      if (!r.affectedRows) return res.status(404).json({ error: 'Kayıt bulunamadı' });
      res.json({ success: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Silme hatası' });
    }
  });

  /** @description POST /admin/staging/reject-word — bir kelimenin bekleyen tüm gruplarını reddeder. Body: { word } */
  app.post('/admin/staging/reject-word', checkAdmin, async (req, res) => {
    try {
      const [r] = await pdb.query(
        "UPDATE staging_entries SET status = 'rejected' WHERE word = ? AND status = 'pending'", [req.body.word]);
      res.json({ success: true, count: r.affectedRows });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Silme hatası' });
    }
  });

  /** @description POST /admin/staging/:id/restore — reddedilen bir grubu tekrar bekleyenlere alır. */
  app.post('/admin/staging/:id/restore', checkAdmin, async (req, res) => {
    try {
      await pdb.query(
        "UPDATE staging_entries SET status = 'pending' WHERE id = ? AND status = 'rejected'", [req.params.id]);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: 'Geri alma hatası' });
    }
  });
};
