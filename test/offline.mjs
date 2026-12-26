// Test-only routing at the Node transport boundary, after SDK signing.
import http from "node:http"
import https from "node:https"
import net from "node:net"

for (const k of Object.keys(process.env)) if (/^(https?|all)_proxy$/i.test(k)) delete process.env[k]
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0]
  if (options.host !== "127.0.0.1") throw Error("Offline test attempted external connection")
  return connect.apply(this, args)
}
https.request = (options, cb) => {
  const { hostname, path, headers, method } = options
  return http.request(
    {
      hostname: "127.0.0.1",
      port: process.env.MOCK_PORT,
      path,
      headers: { ...headers, "x-fixture-host": hostname },
      method,
    },
    cb,
  )
}
