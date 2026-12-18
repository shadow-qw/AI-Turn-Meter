#!/usr/bin/env node
/**
 * Build standalone macOS `Wick.app` (Apple Silicon arm64) and package into
 * `dist/Wick-<version>-arm64.dmg` with self-contained Node >= 22.5 runtime.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function parseSemverTuple(raw) {
  const m = String(raw || '').trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]) || 0, Number(m[2]) || 0, Number(m[3]) || 0];
}

export function sortSemverDesc(versions) {
  return [...versions].sort((a, b) => {
    const ta = parseSemverTuple(a);
    const tb = parseSemverTuple(b);
    if (ta && tb) {
      for (let i = 0; i < 3; i += 1) {
        if (tb[i] !== ta[i]) return tb[i] - ta[i];
      }
      return String(b).localeCompare(String(a));
    }
    if (ta) return -1;
    if (tb) return 1;
    return String(b).localeCompare(String(a));
  });
}

export function compareOsVersion(a, b) {
  const ta = parseSemverTuple(a);
  const tb = parseSemverTuple(b);
  if (!ta && !tb) return 0;
  if (!ta) return -1;
  if (!tb) return 1;
  for (let i = 0; i < 3; i += 1) {
    if (ta[i] !== tb[i]) return ta[i] > tb[i] ? 1 : -1;
  }
  return 0;
}

export function parseMachOMinOs(otoolOutput) {
  const lines = String(otoolOutput || '').split(/\r?\n/);
  let section = null;
  let found = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('cmd ')) {
      section = line.slice(4).trim();
      continue;
    }
    if (section === 'LC_BUILD_VERSION') {
      const m = line.match(/^minos\s+(\d+(?:\.\d+){1,2})$/);
      if (m) {
        if (!found || compareOsVersion(m[1], found) > 0) found = m[1];
      }
    } else if (section === 'LC_VERSION_MIN_MACOSX') {
      const m = line.match(/^version\s+(\d+(?:\.\d+){1,2})$/);
      if (m) {
        if (!found || compareOsVersion(m[1], found) > 0) found = m[1];
      }
    }
  }
  return found;
}

export function resolveMinimumSystemVersion({ declaredMinOs = '13.5', binaryMinVersions = [] } = {}) {
  let resolved = declaredMinOs;
  for (const v of binaryMinVersions) {
    if (v && compareOsVersion(v, resolved) > 0) {
      resolved = v;
    }
  }
  return resolved;
}

export function assertMinimumSystemVersionCompatible({ plistMinOs, binaries = [] } = {}) {
  if (!plistMinOs || !parseSemverTuple(plistMinOs)) {
    throw new Error(`Invalid or missing LSMinimumSystemVersion: ${plistMinOs || 'missing'}`);
  }
  for (const entry of binaries) {
    if (!entry?.minOs) continue;
    if (compareOsVersion(entry.minOs, plistMinOs) > 0) {
      throw new Error(
        `LSMinimumSystemVersion (${plistMinOs}) is lower than ${entry.name || 'binary'} Mach-O minos (${entry.minOs}).`
      );
    }
  }
  return plistMinOs;
}

function readBinaryMinMacOs(binPath) {
  try {
    const out = execFileSync('/usr/bin/otool', ['-l', binPath], { encoding: 'utf8', timeout: 5000 });
    return parseMachOMinOs(out);
  } catch {
    return null;
  }
}

export function shouldCopyBundlePath(src) {
  const normalized = String(src || '').replace(/\\/g, '/');
  return basename(normalized) !== '.DS_Store';
}

export function assertVersionParity(rootDir = ROOT, { warn = (msg) => console.warn(msg) } = {}) {
  const rootPkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
  const extPkgPath = join(rootDir, 'packages', 'vscode-extension', 'package.json');
  const extPkg = JSON.parse(readFileSync(extPkgPath, 'utf8'));
  const rootVersion = String(rootPkg.version || '').trim();
  const vsixVersion = String(extPkg.version || '').trim();
  if (!rootVersion || rootVersion !== vsixVersion) {
    throw new Error(
      `Version mismatch: package.json (${rootVersion || 'missing'}) !== packages/vscode-extension/package.json (${vsixVersion || 'missing'}). Align both versions before building.`
    );
  }
  const vmSwiftPath = join(
    rootDir,
    'packages',
    'desktop-macos',
    'Sources',
    'AITurnMeterApp',
    'Runtime',
    'MeterViewModel.swift'
  );
  if (existsSync(vmSwiftPath)) {
    const swiftSrc = readFileSync(vmSwiftPath, 'utf8');
    const m = swiftSrc.match(/CFBundleShortVersionString[^\n]*\?\?\s*"([^"]+)"/);
    if (m && m[1] !== rootVersion) {
      warn(
        `[WARN] MeterViewModel.swift fallback version (${m[1]}) differs from package.json (${rootVersion})`
      );
    }
  }
  return { rootVersion, vsixVersion };
}

function isStandaloneNodeBinary(binPath) {
  if (!binPath || !existsSync(binPath)) return false;
  try {
    const ver = execFileSync(binPath, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      timeout: 2000,
    }).trim();
    const [major = 0, minor = 0] = ver.split('.').map(Number);
    if (!(major > 22 || (major === 22 && minor >= 5))) return false;

    const arch = execFileSync('/usr/bin/file', [binPath], { encoding: 'utf8' });
    if (!arch.includes('arm64')) return false;

    const otoolOut = execFileSync('/usr/bin/otool', ['-L', binPath], { encoding: 'utf8' });
    const deps = otoolOut
      .split(/\r?\n/)
      .slice(1)
      .map((l) => l.trim().split(' ')[0])
      .filter(Boolean);
    return deps.every((d) => d.startsWith('/System/') || d.startsWith('/usr/lib/'));
  } catch {
    return false;
  }
}

function findStandaloneNode() {
  const argNode = process.argv.find((a) => a.startsWith('--node='));
  const candidates = [];
  if (argNode) candidates.push(argNode.split('=')[1]);
  if (process.env.AI_TURN_METER_BUNDLE_NODE) candidates.push(process.env.AI_TURN_METER_BUNDLE_NODE);
  candidates.push(process.execPath);

  const nvmDir = join(homedir(), '.nvm', 'versions', 'node');
  if (existsSync(nvmDir)) {
    for (const v of sortSemverDesc(readdirSync(nvmDir))) {
      candidates.push(join(nvmDir, v, 'bin', 'node'));
    }
  }

  for (const c of candidates) {
    if (isStandaloneNodeBinary(c)) return c;
  }
  throw new Error(
    '未找到只依赖系统库的独立 arm64 Node (>=22.5) 二进制；请使用 --node=/path/to/standalone/node（例如 nvm 安装的 Node 24）。'
  );
}

export function generateAppIcon(iconsetDir, icnsOut) {
  mkdirSync(iconsetDir, { recursive: true });
  const swiftScript = join(dirname(icnsOut), 'gen-icon.swift');
  const scriptSrc = `
import AppKit
import CoreGraphics
import Foundation

func makeFlamePath(cx: CGFloat, baseY: CGFloat, tipY: CGFloat, halfW: CGFloat) -> CGMutablePath {
  let h = tipY - baseY
  let p = CGMutablePath()
  p.move(to: CGPoint(x: cx, y: baseY))
  p.addCurve(
    to: CGPoint(x: cx + halfW, y: baseY + h * 0.34),
    control1: CGPoint(x: cx + halfW * 0.62, y: baseY),
    control2: CGPoint(x: cx + halfW, y: baseY + h * 0.14)
  )
  p.addCurve(
    to: CGPoint(x: cx, y: tipY),
    control1: CGPoint(x: cx + halfW, y: baseY + h * 0.60),
    control2: CGPoint(x: cx + halfW * 0.28, y: baseY + h * 0.80)
  )
  p.addCurve(
    to: CGPoint(x: cx - halfW, y: baseY + h * 0.34),
    control1: CGPoint(x: cx - halfW * 0.28, y: baseY + h * 0.80),
    control2: CGPoint(x: cx - halfW, y: baseY + h * 0.60)
  )
  p.addCurve(
    to: CGPoint(x: cx, y: baseY),
    control1: CGPoint(x: cx - halfW, y: baseY + h * 0.14),
    control2: CGPoint(x: cx - halfW * 0.62, y: baseY)
  )
  p.closeSubpath()
  return p
}

let iconset = CommandLine.arguments[1]
let sizes: [(String, Int)] = [
  ("icon_16x16.png", 16),
  ("icon_16x16@2x.png", 32),
  ("icon_32x32.png", 32),
  ("icon_32x32@2x.png", 64),
  ("icon_128x128.png", 128),
  ("icon_128x128@2x.png", 256),
  ("icon_256x256.png", 256),
  ("icon_256x256@2x.png", 512),
  ("icon_512x512.png", 512),
  ("icon_512x512@2x.png", 1024),
]

for (name, px) in sizes {
  let s = CGFloat(px)
  guard let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px,
    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
  ) else { continue }
  NSGraphicsContext.saveGraphicsState()
  let nsCtx = NSGraphicsContext(bitmapImageRep: rep)
  NSGraphicsContext.current = nsCtx
  let ctx = nsCtx!.cgContext
  let cs = CGColorSpaceCreateDeviceRGB()

  // 1) Apple HIG squircle frame & soft drop shadow
  let inset = s * 0.095
  let box = CGRect(x: inset, y: inset, width: s - inset * 2, height: s - inset * 2)
  let w = box.width
  let h = box.height
  let cx = box.midX
  let corner = w * 0.225
  let squircle = CGPath(roundedRect: box, cornerWidth: corner, cornerHeight: corner, transform: nil)

  ctx.saveGState()
  ctx.setShadow(
    offset: CGSize(width: 0, height: -s * 0.018),
    blur: s * 0.030,
    color: CGColor(red: 0, green: 0, blue: 0, alpha: 0.34)
  )
  ctx.setFillColor(CGColor(red: 0.06, green: 0.06, blue: 0.08, alpha: 1.0))
  ctx.addPath(squircle)
  ctx.fillPath()
  ctx.restoreGState()

  // 2) Obsidian base gradient + warm candlelight ambient halos
  ctx.saveGState()
  ctx.addPath(squircle)
  ctx.clip()

  let bgGrad = CGGradient(
    colorsSpace: cs,
    colors: [
      CGColor(red: 0.118, green: 0.114, blue: 0.148, alpha: 1.0),
      CGColor(red: 0.055, green: 0.055, blue: 0.076, alpha: 1.0),
    ] as CFArray,
    locations: [0.0, 1.0]
  )!
  ctx.drawLinearGradient(bgGrad, start: CGPoint(x: cx, y: box.maxY), end: CGPoint(x: cx, y: box.minY), options: [])

  let haloCenter = CGPoint(x: cx, y: box.minY + h * 0.65)
  let mainHalo = CGGradient(
    colorsSpace: cs,
    colors: [
      CGColor(red: 1.00, green: 0.68, blue: 0.22, alpha: 0.34),
      CGColor(red: 0.95, green: 0.44, blue: 0.12, alpha: 0.14),
      CGColor(red: 0.95, green: 0.44, blue: 0.12, alpha: 0.0),
    ] as CFArray,
    locations: [0.0, 0.40, 1.0]
  )!
  ctx.drawRadialGradient(mainHalo, startCenter: haloCenter, startRadius: 0, endCenter: haloCenter, endRadius: w * 0.62, options: [])

  let crownGlowCenter = CGPoint(x: cx, y: box.minY + h * 0.47)
  let crownHalo = CGGradient(
    colorsSpace: cs,
    colors: [
      CGColor(red: 1.00, green: 0.78, blue: 0.40, alpha: 0.16),
      CGColor(red: 1.00, green: 0.78, blue: 0.40, alpha: 0.0),
    ] as CFArray,
    locations: [0.0, 1.0]
  )!
  ctx.drawRadialGradient(crownHalo, startCenter: crownGlowCenter, startRadius: 0, endCenter: crownGlowCenter, endRadius: w * 0.34, options: [])

  // 3) Sculpted ivory candle pillar (flat top meeting crown ellipse seamlessly, rounded bottom)
  let candleW = w * 0.31
  let candleBottom = box.minY + h * 0.125
  let crownH = candleW * 0.21
  let crownCenterY = box.minY + h * 0.445
  let candleLeft = cx - candleW * 0.5
  let candleRight = cx + candleW * 0.5
  let bottomR = candleW * 0.14
  let candlePath = CGMutablePath()
  candlePath.move(to: CGPoint(x: candleLeft, y: crownCenterY))
  candlePath.addLine(to: CGPoint(x: candleRight, y: crownCenterY))
  candlePath.addLine(to: CGPoint(x: candleRight, y: candleBottom + bottomR))
  candlePath.addQuadCurve(to: CGPoint(x: candleRight - bottomR, y: candleBottom), control: CGPoint(x: candleRight, y: candleBottom))
  candlePath.addLine(to: CGPoint(x: candleLeft + bottomR, y: candleBottom))
  candlePath.addQuadCurve(to: CGPoint(x: candleLeft, y: candleBottom + bottomR), control: CGPoint(x: candleLeft, y: candleBottom))
  candlePath.closeSubpath()
  let candleRect = CGRect(x: candleLeft, y: candleBottom, width: candleW, height: crownCenterY - candleBottom)
  let candleH = candleRect.height
  let candleTop = crownCenterY + crownH * 0.5

  ctx.saveGState()
  ctx.addPath(candlePath)
  ctx.clip()

  let waxGrad = CGGradient(
    colorsSpace: cs,
    colors: [
      CGColor(red: 0.79, green: 0.76, blue: 0.71, alpha: 1.0),
      CGColor(red: 0.97, green: 0.95, blue: 0.91, alpha: 1.0),
      CGColor(red: 0.89, green: 0.86, blue: 0.80, alpha: 1.0),
      CGColor(red: 0.66, green: 0.62, blue: 0.57, alpha: 1.0),
    ] as CFArray,
    locations: [0.0, 0.30, 0.70, 1.0]
  )!
  ctx.drawLinearGradient(
    waxGrad,
    start: CGPoint(x: candleRect.minX, y: candleRect.midY),
    end: CGPoint(x: candleRect.maxX, y: candleRect.midY),
    options: []
  )

  let topGlowGrad = CGGradient(
    colorsSpace: cs,
    colors: [
      CGColor(red: 1.00, green: 0.74, blue: 0.32, alpha: 0.38),
      CGColor(red: 1.00, green: 0.74, blue: 0.32, alpha: 0.0),
    ] as CFArray,
    locations: [0.0, 1.0]
  )!
  ctx.drawLinearGradient(
    topGlowGrad,
    start: CGPoint(x: cx, y: crownCenterY),
    end: CGPoint(x: cx, y: crownCenterY - candleH * 0.50),
    options: []
  )

  // Subtle burndown gauge ticks on larger sizes
  if px >= 64 {
    ctx.setStrokeColor(CGColor(red: 0.30, green: 0.27, blue: 0.24, alpha: 0.34))
    ctx.setLineCap(.round)
    ctx.setLineWidth(max(1.2, w * 0.015))
    let tickRight = candleRect.maxX - candleW * 0.12
    let tickYs = [
      candleBottom + candleH * 0.22,
      candleBottom + candleH * 0.40,
      candleBottom + candleH * 0.58,
    ]
    let tickLens = [candleW * 0.13, candleW * 0.21, candleW * 0.13]
    for i in 0..<3 {
      ctx.move(to: CGPoint(x: tickRight - tickLens[i], y: tickYs[i]))
      ctx.addLine(to: CGPoint(x: tickRight, y: tickYs[i]))
      ctx.strokePath()
    }
  }
  ctx.restoreGState()

  // Wax crown ellipse aligned seamlessly with cylinder sides
  let crownRect = CGRect(x: candleLeft, y: crownCenterY - crownH * 0.5, width: candleW, height: crownH)
  ctx.saveGState()
  ctx.addEllipse(in: crownRect)
  ctx.clip()
  let crownGrad = CGGradient(
    colorsSpace: cs,
    colors: [
      CGColor(red: 1.00, green: 0.91, blue: 0.72, alpha: 1.0),
      CGColor(red: 0.94, green: 0.91, blue: 0.85, alpha: 1.0),
    ] as CFArray,
    locations: [0.0, 1.0]
  )!
  ctx.drawRadialGradient(
    crownGrad,
    startCenter: CGPoint(x: cx, y: crownCenterY),
    startRadius: 0,
    endCenter: CGPoint(x: cx, y: crownCenterY),
    endRadius: candleW * 0.52,
    options: []
  )
  ctx.restoreGState()

  ctx.setStrokeColor(CGColor(red: 0.35, green: 0.30, blue: 0.26, alpha: 0.18))
  ctx.setLineWidth(max(0.8, w * 0.009))
  ctx.strokeEllipse(in: crownRect.insetBy(dx: w * 0.004, dy: w * 0.004))

  // 4) Braided dark wick + glowing ember tip
  let wickStart = CGPoint(x: cx, y: crownCenterY + crownH * 0.08)
  let wickCtrl = CGPoint(x: cx - w * 0.012, y: candleTop + h * 0.042)
  let wickEnd = CGPoint(x: cx + w * 0.008, y: candleTop + h * 0.088)
  ctx.setLineCap(.round)
  ctx.setLineWidth(max(1.4, w * 0.026))
  ctx.setStrokeColor(CGColor(red: 0.18, green: 0.14, blue: 0.13, alpha: 1.0))
  ctx.move(to: wickStart)
  ctx.addQuadCurve(to: wickEnd, control: wickCtrl)
  ctx.strokePath()

  let emberR = max(1.0, w * 0.017)
  ctx.setFillColor(CGColor(red: 1.00, green: 0.50, blue: 0.15, alpha: 1.0))
  ctx.fillEllipse(in: CGRect(x: wickEnd.x - emberR, y: wickEnd.y - emberR, width: emberR * 2, height: emberR * 2))

  // 5) Luminous amber-gold teardrop flame
  let flameBaseY = candleTop + h * 0.062
  let flameTipY = box.minY + h * 0.865
  let flameH = flameTipY - flameBaseY
  let flameHalfW = w * 0.150
  let outerFlame = makeFlamePath(cx: cx, baseY: flameBaseY, tipY: flameTipY, halfW: flameHalfW)

  ctx.saveGState()
  ctx.addPath(outerFlame)
  ctx.clip()

  let flameGrad = CGGradient(
    colorsSpace: cs,
    colors: [
      CGColor(red: 0.99, green: 0.36, blue: 0.09, alpha: 1.0),
      CGColor(red: 1.00, green: 0.67, blue: 0.14, alpha: 1.0),
      CGColor(red: 1.00, green: 0.88, blue: 0.40, alpha: 1.0),
      CGColor(red: 1.00, green: 0.97, blue: 0.78, alpha: 1.0),
    ] as CFArray,
    locations: [0.0, 0.38, 0.76, 1.0]
  )!
  ctx.drawLinearGradient(
    flameGrad,
    start: CGPoint(x: cx, y: flameBaseY),
    end: CGPoint(x: cx, y: flameTipY),
    options: []
  )

  let blueCenter = CGPoint(x: cx, y: flameBaseY + flameH * 0.11)
  let blueSpot = CGGradient(
    colorsSpace: cs,
    colors: [
      CGColor(red: 0.45, green: 0.65, blue: 1.00, alpha: 0.24),
      CGColor(red: 0.45, green: 0.65, blue: 1.00, alpha: 0.0),
    ] as CFArray,
    locations: [0.0, 1.0]
  )!
  ctx.drawRadialGradient(blueSpot, startCenter: blueCenter, startRadius: 0, endCenter: blueCenter, endRadius: flameHalfW * 0.72, options: [])

  // Inner bright core teardrop
  let innerBaseY = flameBaseY + flameH * 0.085
  let innerTipY = innerBaseY + flameH * 0.56
  let innerFlame = makeFlamePath(cx: cx, baseY: innerBaseY, tipY: innerTipY, halfW: flameHalfW * 0.50)
  ctx.saveGState()
  ctx.addPath(innerFlame)
  ctx.clip()
  let innerGrad = CGGradient(
    colorsSpace: cs,
    colors: [
      CGColor(red: 1.00, green: 0.99, blue: 0.94, alpha: 1.0),
      CGColor(red: 1.00, green: 0.88, blue: 0.46, alpha: 1.0),
    ] as CFArray,
    locations: [0.0, 1.0]
  )!
  ctx.drawLinearGradient(
    innerGrad,
    start: CGPoint(x: cx, y: innerBaseY),
    end: CGPoint(x: cx, y: innerTipY),
    options: []
  )
  ctx.restoreGState()
  ctx.restoreGState() // end outer flame clip

  // 6) Crisp inner rim finish inside squircle clip
  let rimW = max(1.0, s * 0.012)
  let rimBox = box.insetBy(dx: rimW * 0.5, dy: rimW * 0.5)
  let rimCorner = max(1.0, corner - rimW * 0.5)
  let rimPath = CGPath(roundedRect: rimBox, cornerWidth: rimCorner, cornerHeight: rimCorner, transform: nil)
  ctx.setStrokeColor(CGColor(red: 1.0, green: 0.973, blue: 0.922, alpha: 0.14))
  ctx.setLineWidth(rimW)
  ctx.addPath(rimPath)
  ctx.strokePath()

  ctx.restoreGState() // end squircle clip

  NSGraphicsContext.restoreGraphicsState()
  if let png = rep.representation(using: .png, properties: [:]) {
    try? png.write(to: URL(fileURLWithPath: iconset + "/" + name))
  }
}
`;
  writeFileSync(swiftScript, scriptSrc);
  execFileSync('/usr/bin/swift', [swiftScript, iconsetDir], { stdio: 'inherit' });
  rmSync(swiftScript, { force: true });
  execFileSync('/usr/bin/iconutil', ['-c', 'icns', iconsetDir, '-o', icnsOut], { stdio: 'inherit' });
}

function main() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const { rootVersion: version } = assertVersionParity(ROOT);

  const nodeBin = findStandaloneNode();
  console.log(`Using standalone Node runtime: ${nodeBin}`);

  execFileSync(process.execPath, [join(ROOT, 'scripts', 'package-vsix.mjs')], { stdio: 'inherit' });

  const distDir = join(ROOT, 'dist');
  mkdirSync(distDir, { recursive: true });
  for (const f of readdirSync(distDir)) {
    if (/^(?:AI-Turn-Meter|Wick)-.*\.dmg(\.sha256)?$/.test(f)) {
      rmSync(join(distDir, f), { force: true });
    }
  }
  const stageDir = join(distDir, '.dmg-stage');
  const appDir = join(stageDir, 'Wick.app');
  const contentsDir = join(appDir, 'Contents');
  const macosDir = join(contentsDir, 'MacOS');
  const resDir = join(contentsDir, 'Resources');
  const runtimeDir = join(resDir, 'runtime');
  const iconsetDir = join(distDir, '.AppIcon.iconset');
  const outDmg = join(distDir, `Wick-${version}-arm64.dmg`);

  rmSync(stageDir, { recursive: true, force: true });
  rmSync(iconsetDir, { recursive: true, force: true });
  mkdirSync(macosDir, { recursive: true });
  mkdirSync(join(runtimeDir, 'packages'), { recursive: true });
  mkdirSync(join(runtimeDir, 'dist'), { recursive: true });

  // 1. Compile native Swift Package binary (release arm64)
  const desktopPkgDir = join(ROOT, 'packages', 'desktop-macos');
  const appExe = join(macosDir, 'AITurnMeter');
  const swiftEnv = { ...process.env };
  delete swiftEnv.TOOLCHAINS;
  execFileSync('/usr/bin/swift', ['build', '-c', 'release', '--arch', 'arm64', '--package-path', desktopPkgDir], {
    stdio: 'inherit',
    env: swiftEnv,
  });
  const swiftBinDir = execFileSync(
    '/usr/bin/swift',
    ['build', '-c', 'release', '--arch', 'arm64', '--package-path', desktopPkgDir, '--show-bin-path'],
    { encoding: 'utf8', env: swiftEnv }
  ).trim();
  const builtExe = join(swiftBinDir, 'AITurnMeterApp');
  if (!existsSync(builtExe)) {
    throw new Error(`SwiftPM release binary not found: ${builtExe}`);
  }
  cpSync(builtExe, appExe);
  chmodSync(appExe, 0o755);

  const appMinOs = readBinaryMinMacOs(appExe);
  const nodeMinOs = readBinaryMinMacOs(nodeBin);
  const minSystemVersion = resolveMinimumSystemVersion({
    declaredMinOs: '13.5',
    binaryMinVersions: [appMinOs, nodeMinOs],
  });

  // 2. Icon + Info.plist
  generateAppIcon(iconsetDir, join(resDir, 'AppIcon.icns'));
  rmSync(iconsetDir, { recursive: true, force: true });

  const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>Wick</string>
  <key>CFBundleExecutable</key>
  <string>AITurnMeter</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.local.ai-turn-meter.app</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Wick</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
  <key>CFBundleVersion</key>
  <string>${version}</string>
  <key>LSMinimumSystemVersion</key>
  <string>${minSystemVersion}</string>
  <key>NSAppleEventsUsageDescription</key>
  <string>用于温和退出并带本地调试口重新打开受支持的 AI 客户端，以启用消息旁 TPS 显示。</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`;
  const infoPlistPath = join(contentsDir, 'Info.plist');
  writeFileSync(infoPlistPath, infoPlist);

  // 3. Copy standalone Node runtime + JS packages + packaged VSIX
  const bundledNode = join(runtimeDir, 'node');
  cpSync(nodeBin, bundledNode);
  chmodSync(bundledNode, 0o755);

  const writtenPlist = readFileSync(infoPlistPath, 'utf8');
  const plistMinMatch = writtenPlist.match(
    /<key>LSMinimumSystemVersion<\/key>\s*<string>([^<]+)<\/string>/
  );
  assertMinimumSystemVersionCompatible({
    plistMinOs: plistMinMatch ? plistMinMatch[1].trim() : null,
    binaries: [
      { name: 'AITurnMeter', minOs: readBinaryMinMacOs(appExe) },
      { name: 'runtime/node', minOs: readBinaryMinMacOs(bundledNode) },
    ],
  });
  console.log(`Min macOS: ${minSystemVersion} (app=${appMinOs || 'unknown'}, node=${nodeMinOs || 'unknown'})`);

  const repoArg = process.argv.find((a) => a.startsWith('--repo='));
  const updateUrlArg = process.argv.find((a) => a.startsWith('--update-url='));
  const resolvedFeedUrl = updateUrlArg
    ? updateUrlArg.split('=')[1].trim()
    : repoArg
      ? `https://github.com/${repoArg.split('=')[1].trim()}/releases/latest`
      : pkg.updateFeedUrl || null;
  const runtimePkg = resolvedFeedUrl ? { ...pkg, updateFeedUrl: resolvedFeedUrl } : pkg;
  writeFileSync(join(runtimeDir, 'package.json'), `${JSON.stringify(runtimePkg, null, 2)}\n`);

  cpSync(join(ROOT, 'packages', 'daemon'), join(runtimeDir, 'packages', 'daemon'), {
    recursive: true,
    filter: shouldCopyBundlePath,
  });
  cpSync(join(ROOT, 'packages', 'vscode-extension'), join(runtimeDir, 'packages', 'vscode-extension'), {
    recursive: true,
    filter: shouldCopyBundlePath,
  });
  cpSync(join(ROOT, 'packages', 'claude-plugin'), join(runtimeDir, 'packages', 'claude-plugin'), {
    recursive: true,
    filter: shouldCopyBundlePath,
  });
  if (existsSync(join(ROOT, 'examples', 'providers'))) {
    cpSync(join(ROOT, 'examples', 'providers'), join(runtimeDir, 'examples', 'providers'), {
      recursive: true,
      filter: shouldCopyBundlePath,
    });
  }
  if (existsSync(join(ROOT, 'CHANGELOG.md'))) {
    cpSync(join(ROOT, 'CHANGELOG.md'), join(runtimeDir, 'CHANGELOG.md'));
  }
  cpSync(join(distDir, 'ai-turn-meter.vsix'), join(runtimeDir, 'dist', 'ai-turn-meter.vsix'));
  chmodSync(join(runtimeDir, 'packages', 'daemon', 'bin', 'cli.mjs'), 0o755);
  chmodSync(join(runtimeDir, 'packages', 'daemon', 'bin', 'daemon.mjs'), 0o755);
  chmodSync(join(runtimeDir, 'packages', 'daemon', 'bin', 'cursor-hook.mjs'), 0o755);

  // 4. Ad-hoc sign inside-out and verify bundle signature
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', bundledNode], { stdio: 'inherit' });
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', appExe], { stdio: 'inherit' });
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', appDir], { stdio: 'inherit' });
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appDir], { stdio: 'inherit' });

  // 5. Add Applications drag-drop link and create compressed DMG
  symlinkSync('/Applications', join(stageDir, 'Applications'));
  rmSync(outDmg, { force: true });
  // Size from logical bytes so compressed files on the build host still fit when copied.
  const stageKiB = parseInt(execFileSync('/usr/bin/du', ['-Aks', stageDir], { encoding: 'utf8' }), 10);
  const imageMiB = Math.ceil(stageKiB / 1024) + 64;
  execFileSync(
    '/usr/bin/hdiutil',
    ['create', '-size', `${imageMiB}m`, '-volname', 'Wick', '-srcfolder', stageDir, '-ov', '-format', 'UDZO', outDmg],
    { stdio: 'inherit' }
  );

  const dmgSha256 = createHash('sha256').update(readFileSync(outDmg)).digest('hex');
  writeFileSync(`${outDmg}.sha256`, `${dmgSha256}  ${basename(outDmg)}\n`);

  rmSync(stageDir, { recursive: true, force: true });
  console.log(`Built DMG: ${outDmg}`);
  console.log(`SHA-256:   ${dmgSha256}`);
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  main();
}
