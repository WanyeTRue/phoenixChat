const http = require('http');
const path = require('path');
const os = require('os');
const express = require('express');
const { DATA_DIR } = require('./db');
const routes = require('./routes');
const { setupWebSocket } = require('./ws');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Static assets & uploaded files
app.use('/uploads', express.static(path.join(DATA_DIR, 'uploads'), { maxAge: '7d' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// API
app.use('/api', routes);

// SPA fallback
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

const server = http.createServer(app);
setupWebSocket(server);

server.listen(PORT, HOST, () => {
  console.log('\n=================================================');
  console.log('  🔥 phoenixChat 已启动 (零 Nitro / 轻量极速)');
  console.log('=================================================');
  console.log(`  本机访问:   http://localhost:${PORT}`);
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(`  局域网访问: http://${net.address}:${PORT}`);
      }
    }
  }
  console.log('=================================================\n');
});
