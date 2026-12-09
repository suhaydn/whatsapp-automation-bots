'use strict';

/**
 * Ofis Maneviyat ceza görseli: koyu, yağlı boya havasında yatay kart.
 * Solda büyük WANTED / BUSTED yazısı ve isim bandı, sağda siyah beyaz
 * profil fotoğrafı ve üzerinde fırça darbesiyle kırmızı X.
 */
const path = require('path');
const fs = require('fs');
const { createCanvas, loadImage, GlobalFonts } = require('@napi-rs/canvas');

const WIDTH = 1600;
const HEIGHT = 680;
const FONT_DIR = path.join(__dirname, 'fonts');
const TITLE_FONT = 'PenaltyCinzel';
const TEXT_FONT = 'PenaltyInter';
let fontsReady = false;

function ensureFonts() {
  if (fontsReady) return;
  const fonts = [
    ['Cinzel.ttf', TITLE_FONT],
    ['Inter-Regular.ttf', TEXT_FONT]
  ];
  for (const [file, family] of fonts) {
    const fullPath = path.join(FONT_DIR, file);
    if (fs.existsSync(fullPath)) GlobalFonts.registerFromPath(fullPath, family);
  }
  fontsReady = true;
}

/** Aynı kişi için hep aynı fırça izlerini üretmek üzere basit tohumlu rastgele sayı. */
function seededRandom(seedText) {
  let seed = 2166136261;
  for (const ch of String(seedText || 'x')) seed = Math.imul(seed ^ ch.charCodeAt(0), 16777619);
  return () => {
    seed = Math.imul(seed ^ (seed >>> 15), 2246822507);
    seed = Math.imul(seed ^ (seed >>> 13), 3266489909);
    return ((seed ^= seed >>> 16) >>> 0) / 4294967296;
  };
}

function drawCover(ctx, img, x, y, w, h, focusY = 0.35) {
  const scale = Math.max(w / img.width, h / img.height);
  const dw = img.width * scale;
  const dh = img.height * scale;
  ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) * focusY, dw, dh);
}

/** Gri ton + hafif soğuk (yeşil-mavi) renk ve kontrast. */
function gradeRegion(ctx, x, y, w, h, { contrast = 1.15, tint = [0.96, 1.0, 1.0], lift = 0 } = {}) {
  const image = ctx.getImageData(x, y, w, h);
  const data = image.data;
  for (let i = 0; i < data.length; i += 4) {
    let g = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    g = Math.max(0, Math.min(255, (g - 128) * contrast + 128 + lift));
    data[i] = Math.min(255, g * tint[0]);
    data[i + 1] = Math.min(255, g * tint[1]);
    data[i + 2] = Math.min(255, g * tint[2]);
  }
  ctx.putImageData(image, x, y);
}

function addGrain(ctx, rand, amount = 14) {
  const image = ctx.getImageData(0, 0, WIDTH, HEIGHT);
  const data = image.data;
  for (let i = 0; i < data.length; i += 4) {
    const n = (rand() - 0.5) * amount;
    data[i] += n; data[i + 1] += n; data[i + 2] += n;
  }
  ctx.putImageData(image, 0, 0);
}

/** Kenarları düzensiz, yarı saydam bir fırça darbesi. */
function brushStroke(ctx, rand, x1, y1, x2, y2, width, color, bristles = 46, alphaScale = 1) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = color;
  for (let i = 0; i < bristles; i += 1) {
    const offset = (rand() - 0.5) * width;
    const startCut = rand() * 0.12;
    const endCut = 1 - rand() * 0.12;
    ctx.globalAlpha = (0.18 + rand() * 0.35) * alphaScale;
    ctx.lineWidth = 2 + rand() * (width / 9);
    ctx.beginPath();
    ctx.moveTo(x1 + dx * startCut + nx * offset, y1 + dy * startCut + ny * offset);
    const midJitter = (rand() - 0.5) * width * 0.25;
    ctx.quadraticCurveTo(
      x1 + dx * 0.5 + nx * (offset + midJitter), y1 + dy * 0.5 + ny * (offset + midJitter),
      x1 + dx * endCut + nx * offset, y1 + dy * endCut + ny * offset
    );
    ctx.stroke();
  }
  ctx.restore();
}

function drawSilhouette(ctx, x, y, w, h) {
  const g = ctx.createLinearGradient(x, y, x, y + h);
  g.addColorStop(0, '#3a4446');
  g.addColorStop(1, '#1b2224');
  ctx.fillStyle = g;
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = '#5d6769';
  const cx = x + w * 0.55;
  ctx.beginPath();
  ctx.arc(cx, y + h * 0.36, h * 0.17, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.ellipse(cx, y + h * 1.02, h * 0.36, h * 0.42, 0, Math.PI, 0);
  ctx.fill();
}

/** Harf aralıklı metin (canvas letterSpacing desteğine güvenmeden). */
function drawSpaced(ctx, text, x, y, spacingPx) {
  let cursor = x;
  for (const ch of text) {
    ctx.fillText(ch, cursor, y);
    cursor += ctx.measureText(ch).width + spacingPx;
  }
  return cursor - spacingPx;
}

function spacedWidth(ctx, text, spacingPx) {
  let w = 0;
  for (const ch of text) w += ctx.measureText(ch).width + spacingPx;
  return w - spacingPx;
}

function fitSpacedFont(ctx, text, maxWidth, startSize, family, spacingPx) {
  let size = startSize;
  for (; size > 18; size -= 2) {
    ctx.font = `${size}px ${family}`;
    if (spacedWidth(ctx, text, spacingPx) <= maxWidth) break;
  }
  return size;
}

/**
 * @param {object} p
 * @param {'WANTED'|'BUSTED'} p.level
 * @param {string} p.name
 * @param {Buffer|null} p.photo   Profil fotoğrafı (yoksa siluet çizilir)
 * @param {string} [p.subtitle]
 * @param {string} [p.groupName]
 * @returns {Promise<Buffer>} PNG
 */
async function renderPenaltyImage({ level, name, photo = null, subtitle = '', groupName = 'Ofis Maneviyat' }) {
  ensureFonts();
  const rand = seededRandom(`${level}:${name}`);
  const canvas = createCanvas(WIDTH, HEIGHT);
  const ctx = canvas.getContext('2d');

  let img = null;
  if (photo) {
    try {
      img = await loadImage(photo);
    } catch (error) {
      console.warn('⚠️ Ceza görseli: profil fotoğrafı açılamadı:', error.message);
    }
  }

  // 1) Zemin: fotoğrafın bulanık, koyu ve soğuk tonlu hali
  ctx.fillStyle = '#121a1b';
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  if (img) {
    ctx.save();
    ctx.filter = 'blur(28px)';
    drawCover(ctx, img, -60, -60, WIDTH + 120, HEIGHT + 120, 0.4);
    ctx.restore();
    gradeRegion(ctx, 0, 0, WIDTH, HEIGHT, { contrast: 0.8, tint: [0.82, 0.95, 0.95], lift: -20 });
  }
  const shade = ctx.createLinearGradient(0, 0, WIDTH, 0);
  shade.addColorStop(0, 'rgba(10, 16, 17, 0.88)');
  shade.addColorStop(0.55, 'rgba(14, 22, 23, 0.72)');
  shade.addColorStop(1, 'rgba(14, 22, 23, 0.35)');
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);

  // Zeminde dağınık, soluk fırça izleri
  for (let i = 0; i < 4; i += 1) {
    const y = 80 + rand() * (HEIGHT - 160);
    const x = -100 + rand() * 300;
    brushStroke(ctx, rand, x, y, x + 700 + rand() * 500, y + (rand() - 0.5) * 60,
      120 + rand() * 80, 'rgba(150, 175, 172, 1)', 90, 0.12);
  }

  // 2) Sağda portre, sol kenarı zemine eriyerek
  const px = 930;
  const pw = WIDTH - px;
  const portrait = createCanvas(pw, HEIGHT);
  const pctx = portrait.getContext('2d');
  if (img) drawCover(pctx, img, 0, 0, pw, HEIGHT, 0.3);
  else drawSilhouette(pctx, 0, 0, pw, HEIGHT);
  gradeRegion(pctx, 0, 0, pw, HEIGHT, { contrast: 1.2, tint: [0.88, 0.98, 0.97], lift: -28 });
  pctx.globalCompositeOperation = 'destination-out';
  const fade = pctx.createLinearGradient(0, 0, pw * 0.6, 0);
  fade.addColorStop(0, 'rgba(0,0,0,1)');
  fade.addColorStop(1, 'rgba(0,0,0,0)');
  pctx.fillStyle = fade;
  pctx.fillRect(0, 0, pw * 0.6, HEIGHT);
  const bottomFade = pctx.createLinearGradient(0, HEIGHT * 0.78, 0, HEIGHT);
  bottomFade.addColorStop(0, 'rgba(0,0,0,0)');
  bottomFade.addColorStop(1, 'rgba(0,0,0,0.85)');
  pctx.fillStyle = bottomFade;
  pctx.fillRect(0, HEIGHT * 0.78, pw, HEIGHT * 0.22);
  ctx.drawImage(portrait, px, 0);

  // Portrenin üzerine fırçayla kırmızı X
  const cx = px + pw * 0.58;
  const cy = HEIGHT * 0.46;
  const r = Math.min(pw, HEIGHT) * 0.36;
  const red = 'rgba(178, 22, 28, 1)';
  for (let pass = 0; pass < 2; pass += 1) {
    brushStroke(ctx, rand, cx - r, cy - r, cx + r, cy + r, 80, red, 110, 0.9);
    brushStroke(ctx, rand, cx + r, cy - r * 0.95, cx - r * 0.95, cy + r, 80, red, 110, 0.9);
  }

  // 3) Başlık
  const titleX = 80;
  const titleSpacing = 14;
  const titleSize = fitSpacedFont(ctx, level, 840, 210, TITLE_FONT, titleSpacing);
  ctx.font = `${titleSize}px ${TITLE_FONT}`;
  ctx.textBaseline = 'alphabetic';
  brushStroke(ctx, rand, titleX - 60, 255, titleX + spacedWidth(ctx, level, titleSpacing) + 80, 245,
    190, 'rgba(6, 10, 10, 1)', 120, 0.8);
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.75)';
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 6;
  ctx.fillStyle = '#ece6d6';
  drawSpaced(ctx, level, titleX, 320, titleSpacing);
  ctx.restore();

  // 4) İsim bandı
  const bandY = 360;
  const bandH = 104;
  const bandW = 900;
  const band = ctx.createLinearGradient(0, 0, bandW + 120, 0);
  band.addColorStop(0, 'rgba(196, 192, 176, 0.30)');
  band.addColorStop(0.75, 'rgba(196, 192, 176, 0.22)');
  band.addColorStop(1, 'rgba(196, 192, 176, 0)');
  ctx.fillStyle = band;
  ctx.fillRect(0, bandY, bandW + 120, bandH);
  ctx.fillStyle = 'rgba(236, 230, 214, 0.55)';
  ctx.fillRect(0, bandY, bandW, 2);
  ctx.fillRect(0, bandY + bandH - 2, bandW, 2);

  const displayName = String(name || 'Bilinmeyen').toLocaleUpperCase('tr-TR');
  const nameSpacing = 5;
  const nameSize = fitSpacedFont(ctx, displayName, bandW - 120, 64, TITLE_FONT, nameSpacing);
  ctx.font = `${nameSize}px ${TITLE_FONT}`;
  ctx.save();
  ctx.fillStyle = '#f4efe2';
  ctx.shadowColor = 'rgba(0,0,0,0.6)';
  ctx.shadowBlur = 8;
  drawSpaced(ctx, displayName, titleX + 10, bandY + bandH / 2 + nameSize * 0.36, nameSpacing);
  ctx.restore();

  // 5) Alt satırlar
  if (subtitle) {
    ctx.font = `30px ${TEXT_FONT}`;
    ctx.fillStyle = 'rgba(226, 222, 210, 0.85)';
    ctx.fillText(subtitle, titleX + 10, bandY + bandH + 62);
  }
  ctx.font = `22px ${TITLE_FONT}`;
  ctx.fillStyle = 'rgba(226, 222, 210, 0.55)';
  drawSpaced(ctx, String(groupName || '').toLocaleUpperCase('tr-TR'), titleX + 10, HEIGHT - 50, 6);

  addGrain(ctx, rand, 12);
  return canvas.toBuffer('image/png');
}

module.exports = { renderPenaltyImage };
