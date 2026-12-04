// Test fixture: stays alive until killed. Prints "ready" once it is running.
process.stdout.write('ready\n')
setInterval(() => {}, 1000)
