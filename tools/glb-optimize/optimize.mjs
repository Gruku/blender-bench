// User intent: web-optimized GLB companions so the viewer can show a tiny proxy fast and then
// stream a compressed full scene; the raw GLBs stay the source of truth (this never edits them).
// Usage: node optimize.mjs --in src.glb --out dst.glb --kind web|proxy [--tex-cap 2048]
// Prints one JSON line of stats. Run with a big heap for 500 MB inputs (the Python CLI does).
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import {
  dedup, prune, textureCompress, quantize, meshopt, weld, flatten, join, reorder,
} from '@gltf-transform/functions';
import { MeshoptEncoder, MeshoptDecoder, MeshoptSimplifier } from 'meshoptimizer';
import sharp from 'sharp';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

import { createRequire } from 'node:module';
export const TOOL_VERSION = createRequire(import.meta.url)('./package.json').toolVersion;
export const SETTINGS = {
  web: { texCap: 2048, webpQuality: 85, geometry: 'quantize + EXT_meshopt_compression(medium)' },
  proxy: { texCap: 256, webpQuality: 70, targetBytes: 1_000_000, startTris: 60_000, error: 0.2 },
};

async function makeIO() {
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready, MeshoptSimplifier.ready]);
  return new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
    'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder,
  });
}

const texOpts = (cap, quality) => ({
  encoder: sharp, targetFormat: 'webp', resize: [cap, cap], quality, effort: 4,
});

export async function optimizeWeb(io, srcPath, cap = SETTINGS.web.texCap) {
  const doc = await io.read(srcPath);
  await doc.transform(
    dedup(), prune(),
    textureCompress(texOpts(cap, SETTINGS.web.webpQuality)),
    quantize(), meshopt({ encoder: MeshoptEncoder, level: 'medium' }),
  );
  return doc;
}

// gltf-transform's simplify() passes no flags, so thin disconnected geometry (foliage cards)
// never collapses. Calling meshopt directly with Prune drops small isolated components.
function simplifyPruning(ratio, error) {
  return (doc) => {
    for (const mesh of doc.getRoot().listMeshes()) {
      for (const prim of mesh.listPrimitives()) {
        const idx = prim.getIndices(), pos = prim.getAttribute('POSITION');
        if (!idx || !pos || prim.getMode() !== 4) continue;
        const src = new Uint32Array(idx.getArray());
        if (src.length === 0) continue;
        const target = Math.min(src.length, Math.max(3, Math.floor((src.length * ratio) / 3) * 3));
        const [out] = MeshoptSimplifier.simplify(
          src, new Float32Array(pos.getArray()), 3, target, error, ['Prune']);
        if (out.length === 0) { prim.dispose(); continue; } // pruned away entirely
        prim.setIndices(idx.clone().setArray(out)); // clone: accessors can be shared
      }
    }
  };
}

// Proxy: base-colour only, merged, decimated until it fits the byte budget.
// Pre-steps run once; each decimation attempt restarts from that in-memory snapshot.
export async function optimizeProxy(io, srcPath, outPath) {
  const p = SETTINGS.proxy;
  const base = await io.read(srcPath);
  for (const mat of base.getRoot().listMaterials()) {
    mat.setNormalTexture(null).setOcclusionTexture(null).setEmissiveTexture(null)
      .setMetallicRoughnessTexture(null);
  }
  await base.transform(prune(), flatten(), join(), weld());
  let tris = 0;
  for (const m of base.getRoot().listMeshes()) {
    for (const pr of m.listPrimitives()) tris += (pr.getIndices()?.getCount() ?? 0) / 3;
  }
  const snapshot = await io.writeBinary(base);
  let ratio = Math.min(1, p.startTris / Math.max(tris, 1));
  let last = 0;
  for (let attempt = 0; attempt < 9; attempt++) {
    const doc = await io.readBinary(snapshot);
    await doc.transform(
      simplifyPruning(ratio, p.error),
      reorder({ encoder: MeshoptEncoder }),
      prune(),
      textureCompress(texOpts(p.texCap, p.webpQuality)),
      quantize(), meshopt({ encoder: MeshoptEncoder, level: 'high' }),
    );
    const glb = await io.writeBinary(doc);
    last = glb.byteLength;
    fs.writeFileSync(outPath, glb);
    if (last < p.targetBytes) return { ratio, bytes: last, src_tris: tris };
    ratio *= 0.5;
  }
  return { ratio, bytes: last, src_tris: tris, overBudget: true };
}

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : dflt;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const src = arg('in'), out = arg('out'), kind = arg('kind', 'web');
  const cap = Number(arg('tex-cap', SETTINGS.web.texCap));
  if (!src || !out || !['web', 'proxy'].includes(kind)) {
    console.error('usage: optimize.mjs --in a.glb --out b.glb --kind web|proxy [--tex-cap N]');
    process.exit(2);
  }
  const io = await makeIO();
  const tmp = out + '.tmp';
  let stats = {};
  if (kind === 'web') {
    const doc = await optimizeWeb(io, src, cap);
    fs.writeFileSync(tmp, await io.writeBinary(doc));
  } else {
    stats = await optimizeProxy(io, src, tmp);
  }
  fs.renameSync(tmp, out);
  console.log(JSON.stringify({
    kind, tool: TOOL_VERSION, in_bytes: fs.statSync(src).size, out_bytes: fs.statSync(out).size, ...stats,
  }));
}
