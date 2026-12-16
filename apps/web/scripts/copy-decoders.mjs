import { copyFileSync, mkdirSync } from "node:fs";
import { REVISION } from "three";

for (const [dir, names] of Object.entries({
  "draco/gltf": ["draco_decoder.js", "draco_decoder.wasm", "draco_wasm_wrapper.js"],
  basis: ["basis_transcoder.js", "basis_transcoder.wasm"],
})) {
  const target = "public/decoders/r" + REVISION + "/" + dir.split("/")[0];
  mkdirSync(target, { recursive: true });
  for (const name of names) copyFileSync("node_modules/three/examples/jsm/libs/" + dir + "/" + name, target + "/" + name);
}
