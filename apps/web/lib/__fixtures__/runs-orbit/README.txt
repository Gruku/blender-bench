Fixtures for orbit-video discovery (bench-upgrade-005, Task 4).

Isolated from ../runs so the existing newest-first / aggregate assertions there
stay pinned to their exact run set. Each dir exercises one branch of the
`capture.orbit.video` discovery gate in lib/runsData.ts:

  spin-cube__...__20260201-000100  orbit-only  (orbit video, no animation)
  spin-cube__...__20260201-000200  animation + orbit (both distinct artifacts)
  cabin-pond__..._20260201-000300  orbit metrics point at a MISSING file -> null
  cabin-pond__..._20260201-000400  unsafe orbit basename ("o rbit.webm")   -> null
  demo-scene__...__20260201-000000  legacy: no capture.orbit key            -> null
