const express = require('express');
const Database = require('better-sqlite3');
const cheerio = require('cheerio');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Use a persistent volume path on Railway if set, otherwise local file
const dbPath = process.env.DATABASE_PATH || path.join(__dirname, 'family_menu.db');
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');

// 1. Initialize Tables
db.exec(`
  CREATE TABLE IF NOT EXISTS recipes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    source TEXT NOT NULL,
    category TEXT NOT NULL,
    prep_time TEXT DEFAULT '',
    image_url TEXT DEFAULT '',
    times_made INTEGER DEFAULT 0,
    last_made TEXT
  );

  CREATE TABLE IF NOT EXISTS weekly_picks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recipe_id INTEGER NOT NULL,
    picked_by TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    picked_at TEXT DEFAULT (date('now')),
    FOREIGN KEY (recipe_id) REFERENCES recipes(id) ON DELETE CASCADE,
    UNIQUE(recipe_id, picked_by)
  );
`);

// Safely add status column to an already-existing database
try {
  db.exec(`ALTER TABLE weekly_picks ADD COLUMN status TEXT NOT NULL DEFAULT 'queued'`);
} catch (_) {
  // Column already exists — safe to ignore
}

// Helper: combine recipes with who picked them and whether they are planned for This Week
const getAllRecipesWithPicks = () => {
  const recipes = db.prepare(`SELECT * FROM recipes ORDER BY title ASC`).all();
  const picks = db.prepare(`SELECT recipe_id, picked_by, status FROM weekly_picks`).all();

  const meta = {};
  for (const p of picks) {
    if (!meta[p.recipe_id]) meta[p.recipe_id] = { picked_by: [], is_planned: false };
    meta[p.recipe_id].picked_by.push(p.picked_by);
    if (p.status === 'planned') meta[p.recipe_id].is_planned = true;
  }

  return recipes.map(r => ({
    ...r,
    picked_by: meta[r.id]?.picked_by || [],
    is_planned: meta[r.id]?.is_planned || false
  }));
};

// 2. Scrape Helpers
function fallbackFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, '');
    const sourceMap = {
      'cooking.nytimes.com': 'NYT Cooking',
      'seriouseats.com': 'Serious Eats',
      'bonappetit.com': 'Bon Appétit',
      'smittenkitchen.com': 'Smitten Kitchen'
    };
    const slug = u.pathname.split('/').filter(Boolean).pop() || '';
    const cleaned = slug
      .replace(/^\d+-/, '')
      .replace(/\.html?$/i, '')
      .replace(/[-_]+/g, ' ')
      .replace(/\b\w/g, c => c.toUpperCase())
      .trim();

    return {
      title: cleaned,
      source: sourceMap[host] || host,
      image_url: '',
      prep_time: '',
      fallback: true
    };
  } catch {
    return { title: '', source: '', image_url: '', prep_time: '', fallback: true };
  }
}

async function fetchViaMicrolink(url, base) {
  try {
    const mlRes = await fetch(`https://api.microlink.io?url=${encodeURIComponent(url)}`, {
      signal: AbortSignal.timeout(8000)
    });
    if (!mlRes.ok) return null;

    const payload = await mlRes.json();
    const data = payload?.data;
    if (!data) return null;

    const title = (data.title || base.title)
      .replace(/\s*\|\s*NYT Cooking.*$/i, '')
      .replace(/\s*Recipe$/i, '')
      .trim();

    const image_url = data.image?.url || '';
    if (!title && !image_url) return null;

    return {
      title: title || base.title,
      source: base.source,
      image_url,
      prep_time: '',
      fallback: !image_url
    };
  } catch (err) {
    console.warn(`Microlink lookup failed for ${url}: ${err.message}`);
    return null;
  }
}

// 3. API Endpoints
app.get('/api/recipes', (req, res) => {
  try {
    res.json(getAllRecipesWithPicks());
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load recipes' });
  }
});

app.post('/api/recipes', (req, res) => {
  try {
    const { title, url, source, category, prep_time, image_url } = req.body;
    if (!title || !url) {
      return res.status(400).json({ error: 'Title and URL are required' });
    }
    const stmt = db.prepare(`
      INSERT INTO recipes (title, url, source, category, prep_time, image_url)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      title.trim(),
      url.trim(),
      source || 'Online Recipe',
      category || 'Dinner',
      prep_time || '',
      image_url || ''
    );
    const created = db.prepare(`SELECT * FROM recipes WHERE id = ?`).get(info.lastInsertRowid);
    res.status(201).json({ ...created, picked_by: [], is_planned: false });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to add recipe' });
  }
});

// Toggle a family member's request in the Queue
app.post('/api/recipes/:id/toggle-pick', (req, res) => {
  try {
    const recipeId = Number(req.params.id);
    const { picked_by } = req.body;
    if (!picked_by) return res.status(400).json({ error: 'picked_by is required' });

    const existing = db.prepare(
      `SELECT id FROM weekly_picks WHERE recipe_id = ? AND picked_by = ?`
    ).get(recipeId, picked_by);

    if (existing) {
      db.prepare(`DELETE FROM weekly_picks WHERE id = ?`).run(existing.id);
    } else {
      const planned = db.prepare(
        `SELECT id FROM weekly_picks WHERE recipe_id = ? AND status = 'planned' LIMIT 1`
      ).get(recipeId);
      const status = planned ? 'planned' : 'queued';
      db.prepare(
        `INSERT INTO weekly_picks (recipe_id, picked_by, status) VALUES (?, ?, ?)`
      ).run(recipeId, picked_by, status);
    }

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to toggle pick' });
  }
});

// Move a recipe from Queue -> This Week
app.post('/api/recipes/:id/plan', (req, res) => {
  try {
    const recipeId = Number(req.params.id);
    db.prepare(`UPDATE weekly_picks SET status = 'planned' WHERE recipe_id = ?`).run(recipeId);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to move recipe to This Week' });
  }
});

// Send a recipe back from This Week -> Queue (keeping who requested it)
app.post('/api/recipes/:id/unplan', (req, res) => {
  try {
    const recipeId = Number(req.params.id);
    db.prepare(`UPDATE weekly_picks SET status = 'queued' WHERE recipe_id = ?`).run(recipeId);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to move recipe back to Queue' });
  }
});

// Mark a recipe as "Made today" (increments count, updates date, clears from Queue/This Week)
app.post('/api/recipes/:id/made', (req, res) => {
  try {
    const recipeId = Number(req.params.id);
    const today = new Date().toISOString().slice(0, 10);

    const txn = db.transaction(() => {
      db.prepare(`
        UPDATE recipes
        SET times_made = times_made + 1, last_made = ?
        WHERE id = ?
      `).run(today, recipeId);

      db.prepare(`DELETE FROM weekly_picks WHERE recipe_id = ?`).run(recipeId);
    });
    txn();

    const updated = db.prepare(`SELECT * FROM recipes WHERE id = ?`).get(recipeId);
    res.json({ ...updated, picked_by: [], is_planned: false });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update recipe stats' });
  }
});

// Clear only This Week's planned items, leaving the Queue untouched
app.delete('/api/picks', (req, res) => {
  try {
    db.prepare(`DELETE FROM weekly_picks WHERE status = 'planned'`).run();
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to clear This Week' });
  }
});

app.delete('/api/recipes/:id', (req, res) => {
  try {
    db.prepare(`DELETE FROM recipes WHERE id = ?`).run(Number(req.params.id));
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete recipe' });
  }
});

// Auto-fill metadata from NYT Cooking / online recipe URLs
app.post('/api/scrape-recipe', async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ error: 'URL is required' });

  const base = fallbackFromUrl(url);

  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });

    if (!response.ok) {
      const mlResult = await fetchViaMicrolink(url, base);
      return res.json(mlResult || base);
    }

    const html = await response.text();
    const $ = cheerio.load(html);

    let title = $('meta[property="og:title"]').attr('content') || $('title').text() || '';    let image_url = $('meta[property="og:image"]').attr('content') || '';
    let prep_time = '';

    title = title.replace(/\s*\|\s*NYT Cooking.*$/i, '').replace(/\s*Recipe$/i, '').trim();

    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        const data = JSON.parse($(el).html());
        const items = Array.isArray(data) ? data : [data];
        for (const item of items) {
          if (item['@type'] === 'Recipe') {
            if (!image_url && item.image) {
              image_url = Array.isArray(item.image) ? item.image[0] : (item.image.url || item.image);
            }
            const rawTime = item.totalTime || item.cookTime || '';
            const m = rawTime.match(/PT(?:(\d+)H)?(?:(\d+)M)?/);
            if (m) {
              const parts = [];
              if (m[1]) parts.push(`${m[1]}h`);
              if (m[2]) parts.push(`${m[2]}m`);
              prep_time = parts.join(' ');
            }
          }
        }
      } catch (_) {}
    });

    if (!image_url) {
      const mlResult = await fetchViaMicrolink(url, base);
      if (mlResult?.image_url) {
        return res.json({
          title: title || mlResult.title || base.title,
          source: base.source,
          image_url: mlResult.image_url,
          prep_time,
          fallback: false
        });
      }
    }

    return res.json({
      title: title || base.title,
      source: base.source,
      image_url,
      prep_time,
      fallback: !image_url
    });
  } catch (err) {
    const mlResult = await fetchViaMicrolink(url, base);
    return res.json(mlResult || base);
  }
});

app.listen(PORT, () => {
  console.log(`Family Menu running at http://localhost:${PORT}`);
});