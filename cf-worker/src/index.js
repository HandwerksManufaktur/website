/**
 * Handwerksmanufaktur Onboarding – Cloudflare Worker
 */

import { eingangSpeichern } from './eingang.js';
import { handleKonzeptAnfrage } from './konzept.js';
import { handleTerminAnfrage } from './termin.js';
import { handleZugang } from './zugang.js';

const FOLDER_IDS = {
  webdesign: '0AEItEqlPzyB0Uk9PVA',
  shk: '0AC4XaHzbPF-HUk9PVA',
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function b64u(str) {
  return btoa(str).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function bufToB64u(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return b64u(s);
}

// Zugang ~50 Min wiederverwenden (14.12.2026): sonst zahlt jede hochgeladene Datei beim Start erneut die Anmelde-Wartezeit.
const ZUGANG_CACHE = {};
async function getAccessToken(clientEmail, privateKeyPem) {
  const c = ZUGANG_CACHE[clientEmail];
  if (c && c.bis > Date.now()) return c.p;
  const p = getAccessTokenNeu(clientEmail, privateKeyPem);
  ZUGANG_CACHE[clientEmail] = { p, bis: Date.now() + 50 * 60000 };
  p.catch(() => { delete ZUGANG_CACHE[clientEmail]; });
  return p;
}
async function getAccessTokenNeu(clientEmail, privateKeyPem) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: clientEmail,
    scope: 'https://www.googleapis.com/auth/drive',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  };

  const enc = obj => b64u(JSON.stringify(obj));
  const signingInput = `${enc(header)}.${enc(payload)}`;

  const pemNormalized = privateKeyPem.replace(/\\n/g, '\n');
  const pemClean = pemNormalized
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '')
    .trim();

  const binaryStr = atob(pemClean);
  const derBytes = new Uint8Array(binaryStr.length);
  for (let i = 0; i < binaryStr.length; i++) derBytes[i] = binaryStr.charCodeAt(i);

  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8', derBytes.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false, ['sign']
  );

  const sigBuffer = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cryptoKey, new TextEncoder().encode(signingInput));
  const jwt = `${signingInput}.${bufToB64u(sigBuffer)}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`,
  });

  const data = await res.json();
  if (!data.access_token) throw new Error('Token error: ' + JSON.stringify(data));
  return data.access_token;
}

async function mkdir(token, name, parentId) {
  const res = await fetch('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] }),
  });
  const data = await res.json();
  if (!data.id) throw new Error('mkdir failed: ' + JSON.stringify(data));
  return data.id;
}

async function createGoogleDoc(token, name, htmlContent, folderId) {
  const metadata = JSON.stringify({
    name,
    parents: [folderId],
    mimeType: 'application/vnd.google-apps.document',
  });
  const boundary = 'hwm_doc_boundary';
  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    metadata,
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    '',
    htmlContent,
    `--${boundary}--`,
  ].join('\r\n');

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    }
  );
  const data = await res.json();
  if (!data.id) console.error('createGoogleDoc failed:', JSON.stringify(data));
  return data.id;
}

async function sendNotification(env, firmaName, serviceType, driveLink, formData, missing = [], nachreichen = null) {
  if (!env.RESEND_API_KEY) { console.error('[Email] RESEND_API_KEY not set'); return; }
  if (!env.NOTIFY_EMAIL)   { console.error('[Email] NOTIFY_EMAIL not set'); return; }

  const typ = serviceType === 'webdesign' ? 'Webdesign' : 'LeadGen & Recruiting';

  const missingHtml = missing.length ? `<div style="background:#fff7e6;border:1.5px solid #D4860A;border-radius:8px;padding:13px 16px;margin-bottom:18px">
      <div style="font-size:11px;font-weight:700;color:#9a6100;letter-spacing:1px;text-transform:uppercase;margin-bottom:7px">⚠️ Noch offen — mit Kunde klären (${missing.length})</div>
      <ul style="margin:0;padding-left:18px;font-size:12.5px;color:#333;line-height:1.75">${missing.map(m => `<li>${escHtml(m)}</li>`).join('')}</ul>
    </div>` : `<div style="background:#eefaf0;border:1.5px solid #2e9e4f;border-radius:8px;padding:11px 16px;margin-bottom:18px;font-size:12.5px;color:#1d6b35;font-weight:600">✅ Vollständig ausgefüllt — nichts offen.</div>`;
  const rows = formData ? Object.entries(formData).map(([k, v]) => {
    if (k.startsWith('\u2500\u2500')) {
      const title = escHtml(k.replace(/\u2500/g,'').trim());
      return `<tr><td colspan="2" style="padding:11px 16px 5px;background:#1a3a52;font-size:10px;font-weight:700;color:#ffffff;letter-spacing:1.2px;text-transform:uppercase">${title}</td></tr>`;
    }
    if (!v) return '';
    const isIndented = k.startsWith('  ');
    const labelStyle = isIndented
      ? 'padding:6px 14px 6px 28px;color:#999;font-size:12px;vertical-align:top;width:210px;'
      : 'padding:7px 14px;color:#444;font-size:12px;font-weight:500;vertical-align:top;width:210px;';
    return `<tr style="border-bottom:1px solid #f2f2f2"><td style="${labelStyle}">${escHtml(k.trim())}</td>` +
    `<td style="padding:7px 14px;font-size:12px;color:#111">${escHtml(String(v)).replace(/\n/g, '<br>').replace(/\|/g,'·')}</td></tr>`;
  }).join('') : '';

  const html = `<div style="font-family:Arial,sans-serif;max-width:640px;margin:0 auto">
    <div style="background:#1a3a52;padding:22px 26px">
      <div style="font-size:11px;color:rgba(255,255,255,0.5);letter-spacing:1px;text-transform:uppercase;margin-bottom:6px">Neues Onboarding</div>
      <h1 style="color:#fff;margin:0;font-size:22px;font-weight:700">${escHtml(firmaName)}</h1>
      <p style="color:rgba(255,255,255,0.6);margin:5px 0 0;font-size:12px">Leistung: ${escHtml(typ)}</p>
    </div>
    <div style="padding:20px 24px;background:#f4f6f8">
      <a href="${driveLink}" style="display:inline-block;background:#D4860A;color:#fff;padding:11px 22px;border-radius:6px;text-decoration:none;font-weight:700;font-size:13px;margin-bottom:20px">→ Drive-Ordner öffnen</a>
      ${missingHtml}
      ${nachreichen ? `<p style="font-size:12.5px;color:#333;margin:0 0 18px">Link zum Nachreichen von Fotos (für den Kunden, kein Login): <a href="${nachreichen}">${nachreichen}</a></p>` : ''}
      <table style="width:100%;border-collapse:collapse;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,0.10)">
        ${rows}
      </table>
    </div>
  </div>`;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Onboarding <onboarding@handwerksmanufaktur.digital>',
      to: [env.NOTIFY_EMAIL],
      subject: `Neues Onboarding: ${firmaName} (${typ})${missing.length ? ` — ${missing.length} Punkte offen` : ''}`,
      html,
    }),
  });
  const result = await res.json().catch(() => ({}));
  console.log('[Email] Status:', res.status, JSON.stringify(result));
}

async function handleCreateFolders(request, env, ctx) {
  const body = await request.json();
  const { firmaName, leistungen = [], serviceType = 'webdesign', formData = {}, missing = [], clientV = 0 } = body;
  if (!firmaName) return jsonResp({ error: 'firmaName required' }, 400);
  // Versions-Sperre: veraltete, im Browser gecachte Formular-Versionen haben fehlerhafte
  // Upload-Logik (Abbruch bei Foto-Fehlern, doppelte Ordner-Sets). Klare Ansage statt Chaos.
  if (clientV < 4) {
    return jsonResp({ error: 'Diese Seite wurde zwischenzeitlich aktualisiert. Bitte lade die Seite einmal neu (Strg+R bzw. Cmd+R) und sende das Formular danach erneut ab — deine Texteingaben bleiben dabei gespeichert, nur die Fotos musst du nochmal auswählen.' }, 409);
  }

  // Gleiche Abgabe nochmal (Antwort ging am Handy verloren, Kunde tippt erneut): gespeicherte Antwort zurück, nichts doppelt.
  const abgabeId = typeof body.abgabeId === 'string' && /^[a-z0-9]{8,40}$/.test(body.abgabeId) ? body.abgabeId : null;
  if (abgabeId && env.HOCHLADEN_LINKS) {
    const schon = await env.HOCHLADEN_LINKS.get('abgabe:' + abgabeId);
    if (schon) return jsonResp(JSON.parse(schon));
  }

  const token    = await getAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
  const parentId = FOLDER_IDS[serviceType] || FOLDER_IDS.webdesign;

  const rootId     = await mkdir(token, `${firmaName} - Allgemein`, parentId);
  const internId   = await mkdir(token, '_INTERN', rootId);
  await mkdir(token, 'Vertrag', internId);
  const customerFolderId = await mkdir(token, firmaName, rootId);

  const folderIds = {};

  if (serviceType === 'webdesign') {
    folderIds.logo        = await mkdir(token, 'Logo', customerFolderId);
    folderIds.inhaberfoto = await mkdir(token, 'Inhaberfoto', customerFolderId);
    folderIds.teamfotos   = await mkdir(token, 'Teamfotos', customerFolderId);
    const leistungenFolderId = await mkdir(token, 'Leistungen', customerFolderId);
    for (let i = 0; i < leistungen.length; i++) {
      folderIds[`leistung_${i}`] = await mkdir(token, leistungen[i] || `Leistung ${i + 1}`, leistungenFolderId);
    }
    folderIds.sonstiges = await mkdir(token, 'Sonstiges', customerFolderId);
  } else {
    folderIds.inhaberfoto = await mkdir(token, 'Inhaberfoto', customerFolderId);
    folderIds.teamfotos   = await mkdir(token, 'Teamfotos', customerFolderId);
    const leistungenSHKId = await mkdir(token, 'Leistungen', customerFolderId);
    for (let i = 0; i < leistungen.length; i++) {
      folderIds[`leistung_${i}`] = await mkdir(token, leistungen[i] || `Leistung ${i + 1}`, leistungenSHKId);
    }
    const videosId = await mkdir(token, 'Videos', customerFolderId);
    await mkdir(token, 'Rohmaterial', videosId);
    await mkdir(token, 'Fertige Videos', videosId);
    folderIds.skripte   = await mkdir(token, 'Skripte', customerFolderId);
    folderIds.sonstiges = await mkdir(token, 'Sonstiges', customerFolderId);
  }

  const driveLink = `https://drive.google.com/drive/folders/${customerFolderId}`;
  let nachreichen = null;
  try { nachreichen = await nachreichenLink(env, firmaName, serviceType, folderIds, leistungen, customerFolderId); }
  catch (e) { console.error('[Nachreichen-Link]', e.message); }

  // Create Google Doc with form data
  if (formData && Object.keys(formData).length > 0) {
    const typ  = serviceType === 'webdesign' ? 'Webdesign' : 'LeadGen & Recruiting';
    const date = new Date().toLocaleString('de-DE', { timeZone: 'Europe/Berlin' });
    const rows = Object.entries(formData).map(function(entry) {
      var k = entry[0]; var v = entry[1];
      if (k.indexOf('──') === 0) {
        return '<tr><td colspan="2" style="padding:12px 16px 6px;background:#1a3a52;font-weight:700;font-size:11px;color:#ffffff;letter-spacing:1px;text-transform:uppercase;border-top:0">' + escHtml(k.replace(/─/g,'').trim()) + '</td></tr>';
      }
      if (!v) return '';
      var isIndented = k.indexOf('  ') === 0;
      var labelStyle = isIndented
        ? 'padding:6px 14px 6px 28px;color:#999;font-size:12px;vertical-align:top;width:210px;'
        : 'padding:7px 14px;color:#333;font-size:12px;font-weight:500;vertical-align:top;width:210px;';
      return '<tr style="border-bottom:1px solid #f2f2f2"><td style="' + labelStyle + '">' + escHtml(k.trim()) + '</td>' +
      '<td style="padding:7px 14px;font-size:12px;color:#111">' + escHtml(String(v)).replace(/\n/g,'<br>').replace(/\|/g,'·') + '</td></tr>';
    }).join('')
    const docHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="font-family:Arial,sans-serif;max-width:800px;margin:0 auto;padding:20px">` +
      `<div style="background:#1a3a52;padding:20px 24px;border-radius:6px;margin-bottom:20px">` +
      `<div style="font-size:11px;color:rgba(255,255,255,0.5);letter-spacing:1px;text-transform:uppercase;margin-bottom:4px">Onboarding</div>` +
      `<h1 style="color:#ffffff;margin:0;font-size:22px">${escHtml(firmaName)}</h1>` +
      `<p style="color:rgba(255,255,255,0.6);margin:5px 0 0;font-size:12px">Leistung: ${escHtml(typ)} | Eingegangen: ${date}</p>` +
      `</div>` +
      `<table style="width:100%;border-collapse:collapse;box-shadow:0 1px 3px rgba(0,0,0,0.08);border-radius:6px;overflow:hidden">${rows}</table>` +
      `</body></html>`;
    await createGoogleDoc(token, `Onboarding - ${firmaName}`, docHtml, customerFolderId)
      .catch(e => console.error('Doc failed:', e.message));
  }

  // Send email
  try {
    await sendNotification(env, firmaName, serviceType, driveLink, formData, missing, nachreichen);
  } catch(e) {
    console.error('[Email ERROR]', e.message);
  }

  // Eingang als Rohsatz in die eigene D1 (seit 10.11.2026 statt Fremddienst-Tasks): der Mac-Abholer
  // system/scripts/onboarding_eingang.py macht daraus Kunde + Projekt(e) in der Informationsgrundlage.
  // Ein D1-Fehler kippt die Abgabe nie — Drive-Ordner, Formular-Doc und Mail stehen schon.
  let eingangId = null;
  try {
    const r = await eingangSpeichern(env, { firmaName, serviceType, formData, driveLink, leistungen, missing,
                                            rootId, clientV });
    eingangId = r.id;
    console.log('[Eingang OK]', JSON.stringify(r));
  } catch (err) {
    console.error('[Eingang ERROR]', err.message);
  }

  const antwort = { success: true, folderIds, customerFolderId, rootId, driveLink, eingangId, nachreichen };
  if (abgabeId && env.HOCHLADEN_LINKS) {
    try { await env.HOCHLADEN_LINKS.put('abgabe:' + abgabeId, JSON.stringify(antwort), { expirationTtl: 60 * 60 * 24 * 30 }); } catch (e) {}
  }
  return jsonResp(antwort);
}

async function handleStartUpload(request, env) {
  const { fileName, mimeType, folderId, totalSize } = await request.json();
  if (!fileName || !folderId) return jsonResp({ error: 'fileName and folderId required' }, 400);

  const token   = await getAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'X-Upload-Content-Type': mimeType || 'application/octet-stream',
  };
  if (totalSize) headers['X-Upload-Content-Length'] = String(totalSize);
  // 13.12.2026 (Arturi): Mit Origin erlaubt Google dem Formular, die Stücke DIREKT hochzuladen (hochladen-kern.js) —
  // schneller und ohne Worker-Umweg. Nur unsere eigenen Seiten.
  const herkunft = request.headers.get('Origin') || '';
  if (/^https:\/\/([a-z0-9-]+\.)*(handwerksmanufaktur\.digital|handwerksmanufaktur\.workers\.dev|die-handwerksmanufaktur\.de)$/.test(herkunft)) headers.Origin = herkunft;

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true',
    { method: 'POST', headers, body: JSON.stringify({ name: fileName, parents: [folderId] }) }
  );

  if (!res.ok) { const txt = await res.text(); throw new Error(`Drive session ${res.status}: ${txt}`); }
  const sessionUrl = res.headers.get('location');
  if (!sessionUrl) throw new Error('No session URL from Drive');
  return jsonResp({ sessionUrl });
}

async function handleUploadChunk(request, env) {
  const formData  = await request.formData();
  const chunk     = formData.get('chunk');
  const sessionUrl = formData.get('sessionUrl');
  const byteStart = parseInt(formData.get('byteStart'));
  const byteEnd   = parseInt(formData.get('byteEnd'));
  const totalSize = parseInt(formData.get('totalSize'));

  if (!chunk || !sessionUrl) return jsonResp({ error: 'chunk and sessionUrl required' }, 400);
  if (typeof sessionUrl !== 'string' || !/^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\?/.test(sessionUrl) || !/upload_id=/.test(sessionUrl)) return jsonResp({ error: 'ungültig' }, 400);

  const chunkBuffer  = await chunk.arrayBuffer();
  const isLast       = byteEnd + 1 >= totalSize;
  const contentRange = isLast
    ? `bytes ${byteStart}-${byteEnd}/${totalSize}`
    : `bytes ${byteStart}-${byteEnd}/*`;

  const res = await fetch(sessionUrl, {
    method: 'PUT',
    headers: { 'Content-Range': contentRange, 'Content-Type': chunk.type || 'application/octet-stream' },
    body: chunkBuffer,
  });

  if (res.status === 200 || res.status === 201 || res.status === 308) {
    let id = null;
    if (res.status !== 308) { try { id = (await res.json()).id || null; } catch (e) {} }
    return jsonResp({ ok: true, done: res.status !== 308, id });
  }
  const txt = await res.text();
  throw new Error(`Chunk upload failed ${res.status}: ${txt}`);
}

// Stand einer Resumable-Sitzung (für das Weitermachen nach Abbruch/Standby). Der Browser darf den Range-Kopf von Google
// nicht lesen, der Worker schon. Nur echte Drive-Upload-Adressen.
async function handleUploadStand(request) {
  const { sessionUrl, totalSize } = await request.json();
  if (typeof sessionUrl !== 'string' || !/^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\?/.test(sessionUrl) || !/upload_id=/.test(sessionUrl)) return jsonResp({ error: 'ungültig' }, 400);
  const r = await fetch(sessionUrl, { method: 'PUT', headers: { 'Content-Range': 'bytes */' + (Number(totalSize) || '*'), 'Content-Length': '0' } });
  if (r.status === 200 || r.status === 201) { let id = null; try { id = (await r.json()).id || null; } catch (e) {} return jsonResp({ fertig: true, id }); }
  if (r.status === 308) { const rg = r.headers.get('range'); return jsonResp({ pos: rg ? parseInt(rg.split('-')[1], 10) + 1 : 0 }); }
  if (r.status === 404 || r.status === 410) return jsonResp({ weg: true });
  return jsonResp({ error: 'Google ' + r.status }, 502);
}

// 14.12.2026 (Noah: „Vielleicht gibt's ja intern so einen Zwischenschritt … so schnell wie nur möglich“): Fotos laden
// schon hoch, sobald sie ausgewählt sind, in eine Zwischenablage je Abgabe. Beim Absenden verschiebt der Worker sie in
// ihre echten Ordner (Leistung, Logo …). Wer das Formular abbricht, verliert nichts: die Dateien liegen in der Ablage.
const ZWISCHEN_NAME = '_Zwischenablage Onboarding (vor dem Absenden)';
async function findeOderLege(token, name, parentId) {
  const q = encodeURIComponent(`name = '${name.replace(/'/g, "\\'")}' and '${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
  const r = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`, { headers: { Authorization: `Bearer ${token}` } });
  const j = await r.json().catch(() => ({}));
  if (j.files && j.files[0]) return j.files[0].id;
  return mkdir(token, name, parentId);
}
async function handleEingang(request, env) {
  const b = await request.json().catch(() => ({}));
  const abgabeId = typeof b.abgabeId === 'string' && /^[a-z0-9]{8,40}$/.test(b.abgabeId) ? b.abgabeId : null;
  if (!abgabeId || !env.HOCHLADEN_LINKS) return jsonResp({ error: 'abgabeId' }, 400);
  const schon = await env.HOCHLADEN_LINKS.get('eingang:' + abgabeId);
  if (schon) return jsonResp({ folderId: schon });
  const token = await getAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
  const wurzel = await findeOderLege(token, ZWISCHEN_NAME, FOLDER_IDS[b.serviceType] || FOLDER_IDS.webdesign);
  const tag = new Date().toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin' });
  const firma = String(b.firmaName || '').replace(/[\\/\n\r]/g, ' ').trim().slice(0, 80);
  const id = await mkdir(token, `${tag} ${firma || 'ohne Namen'} (${abgabeId.slice(-6)})`, wurzel);
  const tage = 60 * 60 * 24 * 60;
  await env.HOCHLADEN_LINKS.put('eingang:' + abgabeId, id, { expirationTtl: tage });
  await env.HOCHLADEN_LINKS.put('eingangOrdner:' + id, abgabeId, { expirationTtl: tage });
  return jsonResp({ folderId: id });
}
// Dateien aus der Zwischenablage in ihre Ordner. Nur aus echten Zwischenablagen (KV), sonst wäre das ein offener
// Verschiebe-Dienst für die ganze Ablage.
async function handleVerschieben(request, env) {
  const b = await request.json().catch(() => ({}));
  const liste = Array.isArray(b.dateien) ? b.dateien.slice(0, 200) : [];
  if (!liste.length || !env.HOCHLADEN_LINKS) return jsonResp({ error: 'dateien' }, 400);
  const token = await getAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
  const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const erlaubt = {};
  const ok = [], fehler = [];
  // Acht zugleich: 60 Fotos sind so in wenigen Sekunden an ihrem Platz statt nacheinander.
  const erlaubtFuer = (von) => (erlaubt[von] = erlaubt[von] || env.HOCHLADEN_LINKS.get('eingangOrdner:' + von).then((x) => !!x));
  const eine = async (d) => {
    try {
      const von = String(d.von || ''), nach = String(d.nach || '');
      if (!/^[A-Za-z0-9_-]{10,80}$/.test(von) || !/^[A-Za-z0-9_-]{10,80}$/.test(nach)) throw new Error('ordner');
      if (!(await erlaubtFuer(von))) throw new Error('keine Zwischenablage');
      let id = /^[A-Za-z0-9_-]{10,120}$/.test(String(d.id || '')) ? String(d.id) : null;
      if (!id) {
        // Alte Antwort ohne Drive-ID: über Name + Größe in der Zwischenablage finden (oder schon im Ziel?).
        const name = String(d.name || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        for (const ort of [von, nach]) {
          const q = encodeURIComponent(`name = '${name}' and '${ort}' in parents and trashed = false`);
          const r = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,size,parents)&supportsAllDrives=true&includeItemsFromAllDrives=true`, { headers: H });
          const j = await r.json().catch(() => ({}));
          const f = (j.files || []).find((x) => !d.size || Number(x.size) === Number(d.size));
          if (f) { if (ort === nach) { ok.push({ k: d.k, id: f.id }); id = 'schon'; } else id = f.id; break; }
        }
        if (id === 'schon') return;
        if (!id) throw new Error('nicht gefunden');
      }
      const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?addParents=${nach}&removeParents=${von}&supportsAllDrives=true&fields=id,parents`, { method: 'PATCH', headers: H, body: '{}' });
      if (r.ok) { ok.push({ k: d.k, id }); return; }
      // Schon verschoben (zweiter Versuch nach Abbruch): steht die Datei im Ziel, ist alles gut.
      const g = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?fields=parents&supportsAllDrives=true`, { headers: H }).then((x) => x.json()).catch(() => ({}));
      if ((g.parents || []).includes(nach)) { ok.push({ k: d.k, id }); return; }
      throw new Error('Drive ' + r.status);
    } catch (e) { fehler.push({ k: d.k, grund: e.message }); }
  };
  for (let i = 0; i < liste.length; i += 8) await Promise.all(liste.slice(i, i + 8).map(eine));
  return jsonResp({ ok, fehler });
}

// Alle Fotos eines Onboardings sind oben → kurze Mail an Noah, damit niemand Tage auf „ist schon was da?“ wartet.
async function handleUploadFertig(request, env) {
  const b = await request.json().catch(() => ({}));
  const firma = String(b.firmaName || '').slice(0, 120);
  if (!firma || !env.RESEND_API_KEY || !env.NOTIFY_EMAIL || /^zz test/i.test(firma)) return jsonResp({ ok: true });
  const je = Object.entries(b.je || {}).filter(([, n]) => Number(n) > 0).slice(0, 40);
  const summe = je.reduce((a, [, n]) => a + Number(n), 0);
  const fehler = (Array.isArray(b.fehler) ? b.fehler : []).slice(0, 20).map(String);
  const drive = typeof b.drive === 'string' && /^https:\/\/drive\.google\.com\/[A-Za-z0-9_\-\/?=&.]+$/.test(b.drive) ? b.drive : '';
  // Dieselbe Meldung (Betrieb + Anzahl + Fehler) höchstens einmal in 10 Minuten (gegen Doppel- und Spam-Aufrufe).
  // Wird ein Rest später nachgeschickt, ändert sich die Anzahl, dann kommt die neue Meldung durch.
  if (env.HOCHLADEN_LINKS) {
    const sp = 'fertigmail:' + firma.toLowerCase().replace(/[^a-z0-9äöüß]+/g, '-').slice(0, 80) + ':' + Object.values(b.je || {}).reduce((a, n) => a + (Number(n) || 0), 0) + ':' + (Array.isArray(b.fehler) ? b.fehler.length : 0);
    if (await env.HOCHLADEN_LINKS.get(sp)) return jsonResp({ ok: true, schon: true });
    await env.HOCHLADEN_LINKS.put(sp, '1', { expirationTtl: 600 });
  }
  const html = `<p><b>${escHtml(firma)}</b>: alle Fotos aus dem Onboarding sind oben (${summe} Datei${summe === 1 ? '' : 'en'}).</p>` +
    `<ul>${je.map(([k, n]) => `<li>${escHtml(k)}: ${Number(n)}</li>`).join('')}</ul>` +
    (fehler.length ? `<p style="color:#9a4b0b">Nicht hochgeladen: ${fehler.map(escHtml).join(', ')}</p>` : '') +
    (drive ? `<p><a href="${escHtml(drive)}">Zum Drive-Ordner</a></p>` : '');
  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'Onboarding <onboarding@handwerksmanufaktur.digital>', to: [env.NOTIFY_EMAIL], subject: `📥 ${firma}: ${summe} Fotos/Dateien vollständig hochgeladen${fehler.length ? ` (${fehler.length} fehlen)` : ''}`, html }),
  }).catch(() => {});
  return jsonResp({ ok: true });
}

// Nachreichen-Link (hwm-hochladen, gleiche KV): Kunde lädt später weitere Fotos genau in seine Onboarding-Ordner.
async function nachreichenLink(env, firmaName, serviceType, folderIds, leistungen, customerFolderId) {
  if (!env.HOCHLADEN_LINKS) return null;
  const z = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789', b = new Uint8Array(16);
  crypto.getRandomValues(b);
  const k = Array.from(b, (x) => z[x % z.length]).join('');
  const kategorien = [];
  leistungen.forEach((n, i) => { if (folderIds['leistung_' + i]) kategorien.push({ name: n || `Leistung ${i + 1}`, ordner: folderIds['leistung_' + i] }); });
  if (folderIds.teamfotos) kategorien.push({ name: 'Team & Betrieb', ordner: folderIds.teamfotos });
  if (folderIds.inhaberfoto) kategorien.push({ name: 'Inhaberfoto', ordner: folderIds.inhaberfoto });
  if (folderIds.logo) kategorien.push({ name: 'Logo', ordner: folderIds.logo });
  // gleichnamige Leistungen nur einmal als Kachel
  const gesehen = {};
  const kats = kategorien.filter((x) => (gesehen[x.name] ? false : (gesehen[x.name] = true)));
  await env.HOCHLADEN_LINKS.put('link:' + k, JSON.stringify({ name: firmaName, ordner: folderIds.sonstiges || customerFolderId, drive: customerFolderId,
    kategorien: kats, erstellt: new Date().toISOString(), quelle: 'onboarding-' + serviceType }));
  return 'https://hwm-hochladen.handwerksmanufaktur.workers.dev/' + k;
}

/* ---------------- Interner Mailweg für andere Worker (angebot-worker) ---------------- */
function gleichZeit(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function handleInternMail(request, env) {
  if (!env.INTERN_MAIL_SECRET || !gleichZeit(request.headers.get('x-intern-mail-secret') || '', env.INTERN_MAIL_SECRET)) {
    return new Response('Not found', { status: 404, headers: CORS });
  }
  if (!env.RESEND_API_KEY) return jsonResp({ error: 'RESEND_API_KEY fehlt' }, 500);
  const b = await request.json().catch(() => null);
  if (!b || !b.subject || !(b.html || b.text) || !b.to) return jsonResp({ error: 'from, to, subject, html/text nötig' }, 400);
  const from = String(b.from || '');
  // Feste Liste bei Resend verifizierter Kunden-Domains (08.10.2026) — keine beliebigen Domains.
  const KUNDEN_ABSENDER_DOMAINS = ['mehrlebensenergie-praxis.de'];
  const absenderDomain = (from.match(/@([a-z0-9.-]+)>?$/i) || [])[1] || '';
  const absenderOk = absenderDomain.toLowerCase() === 'handwerksmanufaktur.digital' || KUNDEN_ABSENDER_DOMAINS.includes(absenderDomain.toLowerCase());
  if (!absenderOk) return jsonResp({ error: 'Absender nicht erlaubt' }, 400);
  const liste = (x) => (Array.isArray(x) ? x : x ? [x] : []).map(String).slice(0, 10);
  // Testadressen (@resend.dev) gehen nie an Resend: jede Mail zählt aufs Tageslimit (100/Tag), Testläufe haben
  // es am 18./19.12.2026 für echte Mails leergefressen. Antwort sieht für den Aufrufer aus wie ein Erfolg.
  const alleEmpf = [...liste(b.to), ...liste(b.cc), ...liste(b.bcc)];
  if (alleEmpf.length && alleEmpf.every((x) => /@resend\.dev$/i.test(x))) return jsonResp({ id: 'test-nicht-gesendet', test: true });
  const body = { from, to: liste(b.to), subject: String(b.subject).slice(0, 300) };
  if (b.reply_to) body.reply_to = b.reply_to;
  if (b.cc) body.cc = liste(b.cc);
  if (b.bcc) body.bcc = liste(b.bcc);
  if (b.html) body.html = String(b.html);
  if (b.text) body.text = String(b.text);
  if (Array.isArray(b.attachments) && b.attachments.length) {
    body.attachments = b.attachments.slice(0, 5).map((a) => ({ filename: String(a.filename || 'anhang.pdf'), content: String(a.content || '') }));
  }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const txt = await r.text();
  return new Response(txt, { status: r.ok ? 200 : 502, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

// 🌐 Resend-Domains verwalten (08.10.2026): Absender-Domain eines Kunden anlegen/prüfen, ohne Resend-Login.
// Nur mit INTERN_MAIL_SECRET. Aufruf lokal: system/scripts/resend_domain.py
async function handleResendDomain(request, env) {
  if (!env.INTERN_MAIL_SECRET || !gleichZeit(request.headers.get('x-intern-mail-secret') || '', env.INTERN_MAIL_SECRET)) {
    return new Response('Not found', { status: 404, headers: CORS });
  }
  if (!env.RESEND_API_KEY) return jsonResp({ error: 'RESEND_API_KEY fehlt' }, 500);
  const b = await request.json().catch(() => null);
  if (!b || !b.aktion) return jsonResp({ error: 'aktion nötig' }, 400);
  const domain = String(b.domain || '').toLowerCase().trim();
  const api = async (pfad, method, body) => {
    const r = await fetch('https://api.resend.com' + pfad, {
      method,
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, data: j };
  };
  const finden = async () => {
    const l = await api('/domains', 'GET');
    if (!l.ok) return { fehler: l };
    const arr = l.data.data || [];
    return { id: (arr.find((d) => d.name === domain) || {}).id };
  };
  let res;
  if (b.aktion === 'liste') {
    res = await api('/domains', 'GET');
  } else {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return jsonResp({ error: 'domain ungültig' }, 400);
    if (b.aktion === 'anlegen') {
      const f = await finden();
      if (f.fehler) res = f.fehler;
      else if (f.id) res = await api('/domains/' + f.id, 'GET');
      else res = await api('/domains', 'POST', { name: domain, region: 'eu-west-1' });
    } else {
      const f = await finden();
      if (f.fehler) res = f.fehler;
      else if (!f.id) return jsonResp({ error: 'Domain nicht angelegt' }, 404);
      else if (b.aktion === 'pruefen') {
        await api('/domains/' + f.id + '/verify', 'POST');
        res = await api('/domains/' + f.id, 'GET');
      } else if (b.aktion === 'status') res = await api('/domains/' + f.id, 'GET');
      else return jsonResp({ error: 'aktion unbekannt' }, 400);
    }
  }
  return jsonResp({ ok: res.ok, status: res.status, ...res.data }, res.ok ? 200 : 502);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'POST')    return new Response('Method not allowed', { status: 405, headers: CORS });

    try {
      const p = url.pathname;
      // 🎁 Aktionsseite /konzept (29.09.2026): Anfrage → Close-Lead + Mails + D1 (src/konzept.js)
      // ✉️ Interner Mailweg (30.09.2026): der angebot-worker hat keinen Resend-Schlüssel und
      // schickt seine Mails über dieses Service-Binding. Nur mit INTERN_MAIL_SECRET, nur von
      // @handwerksmanufaktur.digital — sonst wäre das ein offenes Mail-Relay.
      if (p === '/intern/mail') return handleInternMail(request, env);
      if (p === '/intern/resend-domain') return handleResendDomain(request, env);
      if (p === '/konzept-anfrage') return handleKonzeptAnfrage(request, env);
      // 📅 Termin-Dialog der Websites (11.11.2026): Themen + Kontakt → Close-Lead + Aufgabe, Buchung → Notiz (src/termin.js)
      if (p === '/termin-anfrage') return handleTerminAnfrage(request, env);
      // 🔐 Zugangsdaten vom Kunden, im Browser verschlüsselt (src/zugang.js, Tabelle kunden_zugang)
      if (p === '/zugang') return handleZugang(request, env);
      if (p === '/create-folders'  || p === '/api/create-folders')  return handleCreateFolders(request, env, ctx);
      if (p === '/start-upload'    || p === '/api/start-upload')    return handleStartUpload(request, env);
      if (p === '/upload-chunk'    || p === '/api/upload-chunk')    return handleUploadChunk(request, env);
      if (p === '/upload-stand')  return handleUploadStand(request);
      if (p === '/upload-fertig') return handleUploadFertig(request, env);
      if (p === '/eingang')       return handleEingang(request, env);
      if (p === '/verschieben')   return handleVerschieben(request, env);
      return new Response('Not found', { status: 404, headers: CORS });
    } catch (err) {
      console.error('[Worker]', err.message);
      return jsonResp({ error: err.message }, 500);
    }
  },
};
