export type AlphaMask = { width: number; height: number; data: Uint8Array };

/** 把播放器上报的 0/255 网格转换成同一掩码结构。 */
export function gridMask(width: number, height: number, values: ArrayLike<number>): AlphaMask {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const data = new Uint8Array(w * h);
  for (let index = 0; index < data.length && index < values.length; index += 1) {
    data[index] = Number(values[index]) > 0 ? 1 : 0;
  }
  return { width: w, height: h, data };
}

/** 命中判断；radius 提供与旧版一致的扩边容差。 */
export function hitTestMask(mask: AlphaMask, x: number, y: number, radius = 2): boolean {
  const centerX = Math.round(x);
  const centerY = Math.round(y);
  if (centerX < -radius || centerY < -radius || centerX > mask.width + radius || centerY > mask.height + radius) {
    return false;
  }
  for (let offsetY = -radius; offsetY <= radius; offsetY += 1) {
    for (let offsetX = -radius; offsetX <= radius; offsetX += 1) {
      const px = centerX + offsetX;
      const py = centerY + offsetY;
      if (px < 0 || py < 0 || px >= mask.width || py >= mask.height) continue;
      if (mask.data[py * mask.width + px]) return true;
    }
  }
  return false;
}
