// Holds a write transaction on a database file, then commits.
// Usage: node hold-write-lock.js <dbPath> <holdMs>
const Database = require('better-sqlite3-multiple-ciphers')

const [dbPath, holdMs] = process.argv.slice(2)
const db = new Database(dbPath)
db.exec('BEGIN IMMEDIATE')
db.prepare("INSERT INTO chats (name, type, external_id) VALUES ('held', 'user', 'held')").run()
process.stdout.write('locked\n')
setTimeout(() => {
  db.exec('COMMIT')
  db.close()
}, Number(holdMs))
