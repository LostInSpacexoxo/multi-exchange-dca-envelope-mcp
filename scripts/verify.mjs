import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "envelope-pack-"))
const npm = process.platform === "win32" ? "npm.cmd" : "npm"
const run = (bin, args, cwd = dir) =>
  execFileSync(bin, args, { cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })
const sensitive = [
  /\/(?:workspace|home|Users|root|tmp|private|var\/folders|mnt|opt\/build)(?:\/|\b)|[A-Z]:[\\/](?:Users|Documents)/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-live-|sk-proj-|npm_|xox[baprs]-|AKIA)[a-zA-Z0-9_-]{12,}/,
  /(?:api[_-]?(?:secret|key|passphrase)|password|private[_-]?key|token|_authToken)["']?\s*[:=]\s*["'][^"'\n]{6,}["']/i,
  /Bearer\s+[\w.-]{16,}|\b0x[a-f0-9]{64}\b|https?:\/\/[^/\s]+:[^/\s]+@/i,
]
try {
  const [pack] = JSON.parse(
    run(npm, ["pack", "--json", "--silent", "--pack-destination", dir], process.cwd()),
  )
  const file = join(dir, pack.filename)
  const names = run("tar", ["-tzf", file]).trim().split("\n")
  assert.equal(names.length, pack.files.length)
  for (const path of names) {
    assert.match(
      path,
      /^package\/(?:dist\/[a-z]+(?:\.d\.ts|\.js)|LICENSE|README\.md|server\.json|package\.json)$/,
    )
    const contents = run("tar", ["-xOzf", file, path])
    assert.ok(!sensitive.some((re) => re.test(contents)), `Sensitive content in ${path}`)
  }
  assert.ok(names.includes("package/server.json"))
  const manifest = JSON.parse(readFileSync("server.json", "utf8"))
  assert.equal(manifest.version, pack.version)
  assert.equal(manifest.packages[0].identifier, pack.name)
  writeFileSync(join(dir, "package.json"), '{"private":true,"type":"module"}')
  run(npm, ["install", "--no-fund", "--no-audit", "--ignore-scripts", file])
  const help = run(join(dir, "node_modules", ".bin", pack.name), ["--help"])
  for (const cmd of ["serve", "bands", "schedule", "run-due", "status", "cancel-owned"])
    assert.ok(help.includes(cmd))
  const consumer = `import { Scheduler, venues, bands, getBands, fetchMarket, tranche, checkpoints, due } from '${pack.name}'
if (venues.length !== 10 || [bands, getBands, fetchMarket, tranche, due, checkpoints].some(f=>typeof f !== 'function')) throw Error('Missing exports')
const s = new Scheduler({journal:'orders.sqlite'})
const result = s.schedule({venue:'kraken',id:'example',start:'2026-01-01T00:00:00Z',budget:50,count:3})
if (result.checkpoints.length !== 3) throw Error('Invalid schedule')
s.close()
`
  writeFileSync(join(dir, "consumer.ts"), `${consumer}const dates: string[] = result.checkpoints\n`)
  run(process.execPath, ["--input-type=module", "-e", consumer])
  run(process.execPath, [
    resolve("node_modules/typescript/bin/tsc"),
    "--noEmit",
    "--strict",
    "--target",
    "ES2023",
    "--module",
    "NodeNext",
    "consumer.ts",
  ])
  console.log(`Verified ${names.length} files, isolated install, CLI, ESM and strict TypeScript`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
