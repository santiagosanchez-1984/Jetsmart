require('dotenv').config();
const http = require('http');
const fs   = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;

function patchRes(res) {
  res.status = function(code) { res._statusCode = code; return res; };
  res.json   = function(obj) {
    res.writeHead(res._statusCode || 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  res.send = function(data) {
    res.writeHead(res._statusCode || 200);
    res.end(String(data));
  };
  const _end = res.end.bind(res);
  res.end = function(data) {
    if (!res.headersSent) res.writeHead(res._statusCode || 200);
    _end(data);
  };
  return res;
}

const server = http.createServer(async (req, res) => {
  const fullUrl = new URL(req.url, `http://localhost:${PORT}`);
  let url = fullUrl.pathname;
  if (url === '/') url = '/api/index'; // mismo rewrite que vercel.json, para requerir login
  req.query = Object.fromEntries(fullUrl.searchParams);
  patchRes(res);

  // Archivos de la app instalable (PWA): manifiesto, service worker, íconos, página sin conexión.
  const PUBLICOS = { '.webmanifest': 'application/manifest+json', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.html': 'text/html; charset=utf-8' };
  if (/^\/(manifest\.webmanifest|sw\.js|offline\.html|icons\/[a-z0-9-]+\.png)$/.test(url)) {
    const archivo = path.join(__dirname, 'public', url.slice(1));
    if (fs.existsSync(archivo)) {
      res.setHeader('Content-Type', PUBLICOS[path.extname(archivo)] || 'application/octet-stream');
      res.setHeader('Cache-Control', url === '/sw.js' ? 'no-cache' : 'public, max-age=86400');
      return res.end(fs.readFileSync(archivo));
    }
  }

  // API routes
  if (url.startsWith('/api/')) {
    const relPath = url.slice(1).replace(/\//g, path.sep);
    let file = path.join(__dirname, relPath + '.js');

    if (!fs.existsSync(file)) {
      // Ruta dinamica estilo Vercel: api/carpeta/[param].js
      const dir = path.dirname(file);
      const lastSegment = path.basename(relPath);
      if (fs.existsSync(dir)) {
        const dynFile = fs.readdirSync(dir).find(f => /^\[.+\]\.js$/.test(f));
        if (dynFile) {
          const paramName = dynFile.slice(1, dynFile.indexOf(']'));
          req.query[paramName] = lastSegment;
          file = path.join(dir, dynFile);
        }
      }
    }

    if (!fs.existsSync(file)) { res.status(404).json({ error: 'Not found' }); return; }

    // Parse body para POST/PUT
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      if (body) try { req.body = JSON.parse(body); } catch {}
      try {
        delete require.cache[require.resolve(file)];
        await require(file)(req, res);
      } catch (e) {
        if (!res.headersSent) res.status(500).json({ error: e.message });
      }
    });
    return;
  }

  res.status(404).send('Not found');
});

server.listen(PORT, () => console.log('JetSMART local: http://localhost:' + PORT));
