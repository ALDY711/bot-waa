const sharp = require('sharp');
const fs = require('fs');
const path = require('path');

const assetsDir = path.join(__dirname, '..', 'assets');
if (!fs.existsSync(assetsDir)) {
  fs.mkdirSync(assetsDir, { recursive: true });
}

const svg = `
<svg width="800" height="450" viewBox="0 0 800 450" xmlns="http://www.w3.org/2000/svg">
  <rect width="100%" height="100%" fill="#0a0a0f"/>
  <defs>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.15"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="100%" height="100%" fill="url(#glow)"/>
  <text x="400" y="210" font-family="Arial, Helvetica, sans-serif" font-size="72" font-weight="900" fill="#ffffff" text-anchor="middle" letter-spacing="3">ALDY BOT</text>
  <line x1="280" y1="245" x2="350" y2="245" stroke="#71717a" stroke-width="2"/>
  <text x="400" y="254" font-family="Arial, Helvetica, sans-serif" font-size="24" font-weight="700" fill="#a1a1aa" text-anchor="middle" letter-spacing="6">BASE</text>
  <line x1="450" y1="245" x2="520" y2="245" stroke="#71717a" stroke-width="2"/>
</svg>
`;

sharp(Buffer.from(svg))
  .jpeg({ quality: 95 })
  .toFile(path.join(assetsDir, 'banner.jpg'))
  .then(() => console.log('Banner image created at assets/banner.jpg'))
  .catch((err) => console.error('Error creating banner:', err));
