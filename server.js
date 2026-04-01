const express = require('express');
const path = require('path');
const QRCode = require('qrcode');
const { nanoid } = require('nanoid');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── Campaigns ────────────────────────────────────────────────────────────────

// Create a new campaign
app.post('/api/campaigns', (req, res) => {
  const { name, destination_url, base_url } = req.body;

  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Campaign name is required' });
  }
  if (!destination_url || !destination_url.trim()) {
    return res.status(400).json({ error: 'Destination URL is required' });
  }
  if (!base_url || !base_url.trim()) {
    return res.status(400).json({ error: 'Base URL is required' });
  }

  // Generate unique 6-char code, retry on collision
  let code;
  let attempts = 0;
  while (attempts < 10) {
    code = nanoid(6);
    const existing = db.prepare('SELECT id FROM campaigns WHERE code = ?').get(code);
    if (!existing) break;
    attempts++;
  }

  try {
    const stmt = db.prepare(
      'INSERT INTO campaigns (name, destination_url, code) VALUES (?, ?, ?)'
    );
    const result = stmt.run(name.trim(), destination_url.trim(), code);

    const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(result.lastInsertRowid);
    const tracking_url = `${base_url.trim()}/r/${code}`;
    const qr_url = `${base_url.trim()}/api/campaigns/${campaign.id}/qr.png`;

    return res.status(201).json({ ...campaign, tracking_url, qr_url, total_scans: 0 });
  } catch (err) {
    console.error('Error creating campaign:', err);
    return res.status(500).json({ error: 'Failed to create campaign' });
  }
});

// List all campaigns with total scan counts
app.get('/api/campaigns', (req, res) => {
  try {
    const campaigns = db.prepare(`
      SELECT c.*, COUNT(s.id) AS total_scans
      FROM campaigns c
      LEFT JOIN scans s ON s.campaign_id = c.id
      GROUP BY c.id
      ORDER BY c.created_at DESC
    `).all();
    return res.json(campaigns);
  } catch (err) {
    console.error('Error fetching campaigns:', err);
    return res.status(500).json({ error: 'Failed to fetch campaigns' });
  }
});

// Get single campaign with scans by day (last 30 days)
app.get('/api/campaigns/:id', (req, res) => {
  const { id } = req.params;
  try {
    const campaign = db.prepare(`
      SELECT c.*, COUNT(s.id) AS total_scans
      FROM campaigns c
      LEFT JOIN scans s ON s.campaign_id = c.id
      WHERE c.id = ?
      GROUP BY c.id
    `).get(id);

    if (!campaign) {
      return res.status(404).json({ error: 'Campaign not found' });
    }

    // Scans per day for the last 30 days
    const scans_by_day = db.prepare(`
      SELECT
        DATE(scanned_at) AS day,
        COUNT(*) AS count
      FROM scans
      WHERE campaign_id = ?
        AND scanned_at >= DATE('now', '-29 days')
      GROUP BY DATE(scanned_at)
      ORDER BY day ASC
    `).all(id);

    // Scans this week
    const scans_this_week = db.prepare(`
      SELECT COUNT(*) AS count
      FROM scans
      WHERE campaign_id = ?
        AND scanned_at >= DATE('now', '-6 days')
    `).get(id).count;

    // Scans today
    const scans_today = db.prepare(`
      SELECT COUNT(*) AS count
      FROM scans
      WHERE campaign_id = ?
        AND DATE(scanned_at) = DATE('now')
    `).get(id).count;

    return res.json({ ...campaign, scans_by_day, scans_this_week, scans_today });
  } catch (err) {
    console.error('Error fetching campaign:', err);
    return res.status(500).json({ error: 'Failed to fetch campaign' });
  }
});

// Delete a campaign (cascades to scans via FK)
app.delete('/api/campaigns/:id', (req, res) => {
  const { id } = req.params;
  try {
    const campaign = db.prepare('SELECT id FROM campaigns WHERE id = ?').get(id);
    if (!campaign) {
      return res.status(404).json({ error: 'Campaign not found' });
    }
    db.prepare('DELETE FROM campaigns WHERE id = ?').run(id);
    return res.json({ success: true });
  } catch (err) {
    console.error('Error deleting campaign:', err);
    return res.status(500).json({ error: 'Failed to delete campaign' });
  }
});

// ─── QR Code generation ───────────────────────────────────────────────────────

function getTrackingUrl(req, code) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.headers['x-forwarded-host'] || req.get('host');
  return `${proto}://${host}/r/${code}`;
}

// Serve QR code as PNG
app.get('/api/campaigns/:id/qr.png', async (req, res) => {
  const { id } = req.params;
  try {
    const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });

    const url = getTrackingUrl(req, campaign.code);
    const buffer = await QRCode.toBuffer(url, {
      type: 'png',
      width: 400,
      margin: 2,
      color: { dark: '#1a0533', light: '#ffffff' },
      errorCorrectionLevel: 'H'
    });

    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=3600');
    return res.send(buffer);
  } catch (err) {
    console.error('Error generating QR PNG:', err);
    return res.status(500).json({ error: 'Failed to generate QR code' });
  }
});

// Serve QR code as SVG
app.get('/api/campaigns/:id/qr.svg', async (req, res) => {
  const { id } = req.params;
  try {
    const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });

    const url = getTrackingUrl(req, campaign.code);
    const svg = await QRCode.toString(url, {
      type: 'svg',
      width: 400,
      margin: 2,
      color: { dark: '#1a0533', light: '#ffffff' },
      errorCorrectionLevel: 'H'
    });

    res.set('Content-Type', 'image/svg+xml');
    res.set('Cache-Control', 'public, max-age=3600');
    return res.send(svg);
  } catch (err) {
    console.error('Error generating QR SVG:', err);
    return res.status(500).json({ error: 'Failed to generate QR code' });
  }
});

// ─── Tracking redirect ────────────────────────────────────────────────────────

app.get('/r/:code', (req, res) => {
  const { code } = req.params;
  try {
    const campaign = db.prepare('SELECT * FROM campaigns WHERE code = ?').get(code);
    if (!campaign) {
      return res.status(404).send('Link not found');
    }

    // Log the scan
    const ip =
      req.headers['x-forwarded-for']?.split(',')[0].trim() ||
      req.socket.remoteAddress ||
      null;
    const user_agent = req.headers['user-agent'] || null;

    db.prepare(
      'INSERT INTO scans (campaign_id, ip, user_agent) VALUES (?, ?, ?)'
    ).run(campaign.id, ip, user_agent);

    return res.redirect(302, campaign.destination_url);
  } catch (err) {
    console.error('Error handling redirect:', err);
    return res.status(500).send('Server error');
  }
});

// ─── Start server ─────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`QR Tracker running at http://localhost:${PORT}`);
});
