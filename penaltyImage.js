'use strict';

/**
 * Ofis Maneviyat ceza görseli: assets/penalty-background.jpg şablonu üzerine
 * solda büyük WANTED / BUSTED yazısı ve isim, sağda siyah beyaz profil
 * fotoğrafı ve üzerinde assets/penalty-x.png kırmızı X.
 */
const path = require('path');
const fs = require('fs');
const { createCanvas, loadImage, GlobalFonts } = require('@napi-rs/canvas');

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
  // Zemin şablonu görünsün diye yalnızca siluet çizilir.
  ctx.fillStyle = 'rgba(170, 186, 180, 0.85)';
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

// Tasarım şablonu (arka plan) ve fırça X görseli. Koordinatlar şablona göre ayarlıdır.
const BACKGROUND_PATH = path.join(__dirname, 'assets', 'penalty-background.jpg');
const X_MARK_PATH = path.join(__dirname, 'assets', 'penalty-x.png');
const LAYOUT = Object.freeze({
  width: 1923,
  height: 818,
  titleX: 110,
  titleBaseline: 382,   // siyah fırça izinin ortası
  titleMaxWidth: 1060,
  bandTop: 437,
  bandBottom: 533,
  bandTextMaxWidth: 1000,
  subtitleY: 600,
  footerY: 770,
  portraitX: 1080,      // sağdaki boş, sisli alan
  xMarkSize: 560
});
let templateCache = null;

async function loadTemplate() {
  if (templateCache) return templateCache;
  const [background, xMark] = await Promise.all([
    fs.existsSync(BACKGROUND_PATH) ? loadImage(BACKGROUND_PATH) : null,
    fs.existsSync(X_MARK_PATH) ? loadImage(X_MARK_PATH) : null
  ]);
  templateCache = { background, xMark };
  return templateCache;
}

/**
 * @param {object} p
 * @param {'WANTED'|'BUSTED'} p.level
 * @param {string} p.name
 * @param {Buffer|null} p.photo   Profil fotoğrafı (yoksa siluet çizilir)
 * @param {string} [p.subtitle]
 * @param {string} [p.groupName]
 * @returns {Promise<Buffer>} JPEG
 */
async function renderPenaltyImage({ level, name, photo = null, subtitle = '', groupName = 'Ofis Maneviyat' }) {
  ensureFonts();
  const L = LAYOUT;
  const rand = seededRandom(`${level}:${name}`);
  const { background, xMark } = await loadTemplate();
  const canvas = createCanvas(L.width, L.height);
  const ctx = canvas.getContext('2d');

  // 1) Arka plan şablonu
  if (background) {
    ctx.drawImage(background, 0, 0, L.width, L.height);
  } else {
    ctx.fillStyle = '#1b2523';
    ctx.fillRect(0, 0, L.width, L.height);
  }

  let img = null;
  if (photo) {
    try {
      img = await loadImage(photo);
    } catch (error) {
      console.warn('⚠️ Ceza görseli: profil fotoğrafı açılamadı:', error.message);
    }
  }

  // 2) Sağda portre: siyah beyaz, şablonun yeşil-gri tonuna yakın, sol ve alt kenarı zemine eriyerek
  const px = L.portraitX;
  const pw = L.width - px;
  const portrait = createCanvas(pw, L.height);
  const pctx = portrait.getContext('2d');
  if (img) drawCover(pctx, img, 0, 0, pw, L.height, 0.3);
  else drawSilhouette(pctx, 0, 0, pw, L.height);
  gradeRegion(pctx, 0, 0, pw, L.height, { contrast: 1.15, tint: [0.86, 0.97, 0.92], lift: -22 });
  pctx.globalCompositeOperation = 'destination-out';
  const fade = pctx.createLinearGradient(0, 0, pw * 0.55, 0);
  fade.addColorStop(0, 'rgba(0,0,0,1)');
  fade.addColorStop(1, 'rgba(0,0,0,0)');
  pctx.fillStyle = fade;
  pctx.fillRect(0, 0, pw * 0.55, L.height);
  const bottomFade = pctx.createLinearGradient(0, L.height * 0.75, 0, L.height);
  bottomFade.addColorStop(0, 'rgba(0,0,0,0)');
  bottomFade.addColorStop(1, 'rgba(0,0,0,0.9)');
  pctx.fillStyle = bottomFade;
  pctx.fillRect(0, L.height * 0.75, pw, L.height * 0.25);
  const topFade = pctx.createLinearGradient(0, 0, 0, L.height * 0.12);
  topFade.addColorStop(0, 'rgba(0,0,0,0.6)');
  topFade.addColorStop(1, 'rgba(0,0,0,0)');
  pctx.fillStyle = topFade;
  pctx.fillRect(0, 0, pw, L.height * 0.12);
  ctx.globalAlpha = 0.92;
  ctx.drawImage(portrait, px, 0);
  ctx.globalAlpha = 1;

  // 3) Portrenin üzerine kırmızı X
  const cx = px + pw * 0.56;
  const cy = L.height * 0.47;
  if (xMark) {
    ctx.globalAlpha = 0.93;
    ctx.drawImage(xMark, cx - L.xMarkSize / 2, cy - L.xMarkSize / 2, L.xMarkSize, L.xMarkSize);
    ctx.globalAlpha = 1;
  } else {
    const r = L.xMarkSize * 0.4;
    for (let pass = 0; pass < 2; pass += 1) {
      brushStroke(ctx, rand, cx - r, cy - r, cx + r, cy + r, 80, 'rgba(160, 14, 18, 1)', 110, 0.9);
      brushStroke(ctx, rand, cx + r, cy - r, cx - r, cy + r, 80, 'rgba(160, 14, 18, 1)', 110, 0.9);
    }
  }

  // 4) Başlık (siyah fırça izinin üzerinde)
  ctx.textBaseline = 'alphabetic';
  const titleSpacing = 18;
  const titleSize = fitSpacedFont(ctx, level, L.titleMaxWidth, 230, TITLE_FONT, titleSpacing);
  ctx.font = `${titleSize}px ${TITLE_FONT}`;
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.8)';
  ctx.shadowBlur = 20;
  ctx.shadowOffsetY = 6;
  ctx.fillStyle = '#ebe5d3';
  drawSpaced(ctx, level, L.titleX, L.titleBaseline, titleSpacing);
  ctx.restore();

  // 5) İsim (açık renkli bant üzerinde)
  const displayName = String(name || 'Bilinmeyen').toLocaleUpperCase('tr-TR');
  const nameSpacing = 6;
  const nameSize = fitSpacedFont(ctx, displayName, L.bandTextMaxWidth, 72, TITLE_FONT, nameSpacing);
  ctx.font = `${nameSize}px ${TITLE_FONT}`;
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.65)';
  ctx.shadowBlur = 10;
  ctx.fillStyle = '#f5f0e3';
  const bandMid = (L.bandTop + L.bandBottom) / 2;
  drawSpaced(ctx, displayName, L.titleX + 10, bandMid + nameSize * 0.36, nameSpacing);
  ctx.restore();

  // 6) Alt satırlar
  if (subtitle) {
    ctx.save();
    ctx.font = `34px ${TEXT_FONT}`;
    ctx.fillStyle = 'rgba(232, 228, 214, 0.88)';
    ctx.shadowColor = 'rgba(0,0,0,0.6)';
    ctx.shadowBlur = 6;
    ctx.fillText(subtitle, L.titleX + 10, L.subtitleY);
    ctx.restore();
  }
  ctx.font = `26px ${TITLE_FONT}`;
  ctx.fillStyle = 'rgba(232, 228, 214, 0.55)';
  drawSpaced(ctx, String(groupName || '').toLocaleUpperCase('tr-TR'), L.titleX + 10, L.footerY, 7);

  return canvas.toBuffer('image/jpeg', 92);
}

module.exports = { renderPenaltyImage };
