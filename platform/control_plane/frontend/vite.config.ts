import path from "path"
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    port: 3000,
    // Bind every interface rather than inheriting whatever `localhost` resolves to.
    // Without this, Node 17+ resolves `localhost` to ::1 first and Vite listens on
    // [::1]:3000 ONLY -- measured on this machine: 127.0.0.1:3000 returned
    // ECONNREFUSED while [::1]:3000 returned 200. Any IPv4 client then cannot reach
    // the dev server, which surfaces in the UI as "Couldn't reach the AgentCore
    // service" and reads like a backend outage.
    host: true,
    proxy: {
      '/api': {
        // `localhost`, NOT a pinned family. THREE sessions reached three different
        // confident conclusions about this one line on 2026-11-12, every one from real
        // measurements, so the evidence is recorded here rather than the verdict alone.
        //
        // The original comment read: "127.0.0.1, not `localhost`: same resolution
        // ambiguity as above. The backend container publishes on both families so
        // `localhost` happens to work today, but pinning it removes a failure mode that
        // only appears when the host's resolution order changes." Sound reasoning; the
        // premise is what turned out to be false.
        //
        // WHAT IS TRUE, measured with `curl --max-time 20 http://<addr>/ping`:
        //
        //   when                                   127.0.0.1   [::1]   proxy :3000
        //   first observation                          000       200       502
        //   after `up -d --force-recreate backend`     200       200       200
        //   ~2h later, no restart                      000       200       502
        //
        // The MIDDLE ROW is the load-bearing one. With only the first and third you cannot
        // distinguish "the pin selects a dead listener" from "a restarting container had
        // not finished binding" — which is precisely why one session concluded the former,
        // retracted to the latter, and a second session repeated the sequence. A confirmed
        // all-green interval between them rules out both: **Docker's IPv4 publish comes
        // back on a recreate and then degrades on its own, while the ASGI server stays
        // healthy** (`Started server process` with no later `Finished`, and `[::1]:8000`
        // serving 200 throughout).
        //
        // THE MEASUREMENT THAT SETTLED IT, which none of the three had taken because we
        // each probed the two literals and `localhost` only when they were in the SAME
        // state. Taken from Node — the runtime the proxy actually uses, whose resolution
        // differs from curl's — while IPv4 was down and the backend was healthy:
        //
        //   http.request 127.0.0.1  ->  ECONNREFUSED  (18ms)
        //   http.request ::1        ->  200           (44ms)
        //   http.request localhost  ->  200           (90ms)
        //   node v24.11.0, net.getDefaultAutoSelectFamily() === true
        //
        // `autoSelectFamily` (Happy Eyeballs, RFC 8305) is ON by default from Node 20, so
        // `localhost` races `::1` and `127.0.0.1` and uses whichever connects. It therefore
        // survives exactly the condition that kills either pin. The original objection to
        // `localhost` was resolution ambiguity; on this host that ambiguity is the feature,
        // because one family is intermittently down and `localhost` does not care which.
        //
        // STILL TRUE AND STILL THE FIRST THING TO CHECK: a 502 here is more often a dead
        // upstream than a proxy fault. `docker compose ps` reporting `Up` with a published
        // port proves nothing — the ASGI server has exited five times today while the
        // container stayed `Up` and its background threads kept logging. Run
        // `docker compose logs backend | grep -E "Started server process|Finished server
        // process"` and look for a `Finished` with no later `Started`. And prove liveness
        // on ALL THREE addresses, not one: a 200 on `localhost` alone proves only that
        // some family is up, and a partial bind is indistinguishable from a dead pin.
        target: 'http://localhost:8000',
        changeOrigin: true,
        secure: false,
      },
    },
  },
})
