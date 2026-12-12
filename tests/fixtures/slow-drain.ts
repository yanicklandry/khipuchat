// Test fixture: on the first SIGTERM drains for a while and exits 0; repeats are
// ignored. Every SIGTERM received is printed so a test can count them.
const DRAIN_MS = 1500

let draining = false
process.on('SIGTERM', () => {
  process.stdout.write('sigterm\n')
  if (draining) return
  draining = true
  setTimeout(() => {
    process.stdout.write('drained\n', () => process.exit(0))
  }, DRAIN_MS)
})
process.stdout.write('ready\n')
setInterval(() => {}, 1000)

export {}
