'use strict';

/**
 * Ofis Maneviyat ceza görseli: profil fotoğrafı siyah beyaz, üzerinde kırmızı X
 * ve WANTED / BUSTED yazısı.
 */
const path = require('path');
const fs = require('fs');
const { createCanvas, loadImage, GlobalFonts } = require('@napi-rs/canvas');

const SIZE = 1080;
const FONT_DIR = path.join(__dirname, 'fonts');
let fontsReady = false;

function ensureFonts() {
  if (fontsReady) return;
  const semiBold = path.join(FONT_DIR, 'Inter-SemiBold.ttf');
  const regular = path.join(FONT_DIR, 'Inter-Regular.ttf');
  if (fs.existsSync(semiBold)) GlobalFonts.registerFromPath(semiBold, 'PenaltyInterSemiBold');
  if (fs.existsSync(regular)) GlobalFonts.registerFromPath(regular, 'PenaltyInter');
  fontsReady = true;
}

function toGrayscale(ctx, x, y, w, h) {
  const image = ctx.getImageData(x, y, w, h);
  const data = image.data;
  for (let i = 0; i < data.length; i += 4) {
    // Biraz kontrast ekleyerek "aranıyor afişi" havası ver.
    let gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    gray = Math.max(0, Math.min(255, (gray - 128) * 1.25 + 128));
    data[i] = data[i + 1] = data[i + 2] = gray;
  }
  ctx.putImageData(image, x, y);
}

function drawSilhouette(ctx, x, y, size) {
  ctx.save();
  ctx.fillStyle = '#d6d6d6';
  ctx.fillRect(x, y, size, size);
  ctx.fillStyle = '#8a8a8a';
  ctx.beginPath();
  ctx.arc(x + size / 2, y + size * 0.38, size * 0.18, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.ellipse(x + size / 2, y + size * 0.95, size * 0.34, size * 0.36, 0, Math.PI, 0);
  ctx.fill();
  ctx.restore();
}

function drawCover(ctx, img, x, y, size) {
  const scale = Math.max(size / img.width, size / img.height);
  const w = img.width * scale;
  const h = img.height * scale;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, size, size);
  ctx.clip();
  ctx.drawImage(img, x + (size - w) / 2, y + (size - h) / 2, w, h);
  ctx.restore();
}

function fitText(ctx, text, maxWidth, startSize, family) {
  let size = startSize;
  do {
    ctx.font = `${size}px ${family}`;
    if (ctx.measureText(text).width <= maxWidth) break;
    size -= 4;
  } while (size > 20);
  return size;
}

/**
 * @param {object} p
 * @param {'WANTED'|'BUSTED'} p.level
 * @param {string} p.name
 * @param {Buffer|null} p.photo   Profil fotoğrafı (yoksa siluet çizilir)
 * @param {string} [p.subtitle]  Alt satır (örn. "Bu hafta 3. kaçırma")
 * @param {string} [p.groupName]
 * @returns {Promise<Buffer>} PNG
 */
async function renderPenaltyImage({ level, name, photo = null, subtitle = '', groupName = 'Ofis Maneviyat' }) {
  ensureFonts();
  const bold = 'PenaltyInterSemiBold, sans-serif';
  const regular = 'PenaltyInter, sans-serif';
  const canvas = createCanvas(SIZE, SIZE);
  const ctx = canvas.getContext('2d');

  // Eski afiş kağıdı zemini
  ctx.fillStyle = '#efe9dc';
  ctx.fillRect(0, 0, SIZE, SIZE);
  ctx.strokeStyle = '#1c1c1c';
  ctx.lineWidth = 14;
  ctx.strokeRect(28, 28, SIZE - 56, SIZE - 56);

  // Başlık
  ctx.fillStyle = '#111';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  fitText(ctx, level, SIZE - 160, 190, bold);
  ctx.fillText(level, SIZE / 2, 220);

  // Fotoğraf
  const photoSize = 560;
  const px = (SIZE - photoSize) / 2;
  const py = 270;
  let drawn = false;
  if (photo) {
    try {
      const img = await loadImage(photo);
      drawCover(ctx, img, px, py, photoSize);
      drawn = true;
    } catch (error) {
      console.warn('⚠️ Ceza görseli: profil fotoğrafı açılamadı:', error.message);
    }
  }
  if (!drawn) drawSilhouette(ctx, px, py, photoSize);
  toGrayscale(ctx, px, py, photoSize, photoSize);
  ctx.lineWidth = 10;
  ctx.strokeStyle = '#111';
  ctx.strokeRect(px, py, photoSize, photoSize);

  // Kırmızı X
  ctx.save();
  ctx.strokeStyle = 'rgba(214, 24, 24, 0.9)';
  ctx.lineWidth = 46;
  ctx.lineCap = 'round';
  const pad = 40;
  ctx.beginPath();
  ctx.moveTo(px + pad, py + pad);
  ctx.lineTo(px + photoSize - pad, py + photoSize - pad);
  ctx.moveTo(px + photoSize - pad, py + pad);
  ctx.lineTo(px + pad, py + photoSize - pad);
  ctx.stroke();
  ctx.restore();

  // İsim ve alt satır
  ctx.fillStyle = '#111';
  const displayName = String(name || 'Bilinmeyen').toLocaleUpperCase('tr-TR');
  fitText(ctx, displayName, SIZE - 160, 78, bold);
  ctx.fillText(displayName, SIZE / 2, py + photoSize + 100);

  if (subtitle) {
    fitText(ctx, subtitle, SIZE - 160, 40, regular);
    ctx.fillStyle = '#333';
    ctx.fillText(subtitle, SIZE / 2, py + photoSize + 150);
  }

  ctx.font = `24px ${regular}`;
  ctx.fillStyle = '#555';
  ctx.fillText(groupName, SIZE / 2, SIZE - 46);

  return canvas.toBuffer('image/png');
}

module.exports = { renderPenaltyImage };
