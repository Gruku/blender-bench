Self-hosted decoder assets for the 3D viewer (no CDN). Copied from three@0.185 `examples/jsm/libs/{draco/gltf,basis}` into `r185/` (the directory is named after `THREE.REVISION`).
When bumping three: copy the new files into a new `r<revision>/` directory and delete the old one. Meshopt needs no asset: it ships as JS inside three.
