import { describe, expect, test } from "bun:test";
import {
  detectAntiBot,
  RateLimiter,
  ProxyManager,
  retryWithBackoff,
  parseRetryAfter,
} from "./resilience.js";

describe("Resilience Module (resilience.ts)", () => {
  describe("detectAntiBot", () => {
    test("should flag HTTP status 403, 429, and 503 as blocked", () => {
      expect(detectAntiBot(403, "<html>Forbidden</html>").isBlocked).toBe(true);
      expect(detectAntiBot(429, "<html>Rate limit</html>").isBlocked).toBe(true);
      expect(detectAntiBot(503, "<html>Service Unavailable</html>").isBlocked).toBe(true);
      expect(detectAntiBot(200, "<html>Clean page content</html>").isBlocked).toBe(false);
    });

    test("should detect Cloudflare & CAPTCHA signatures in HTML text", () => {
      const cfHtml = "<html><head><title>Just a moment...</title></head><body>cf-browser-verification</body></html>";
      const result = detectAntiBot(200, cfHtml);
      expect(result.isBlocked).toBe(true);
      expect(result.reason?.toLowerCase()).toContain("just a moment");
    });

    test("should NOT treat a real page that merely references 'cloudflare' as blocked", () => {
      // A legitimately-loaded page that references cloudflare CDN/config must not be
      // rejected — this is the false-positive regression (n8n.io / FB-docs).
      const realPage = "<html><head><title>AI Workflow Automation Platform - n8n</title></head><body>Hosted via <a href='https://cdnjs.cloudflare.com/...'>cdn</a> and <script src='https://cloudflare.com/run.js'></script></body></html>";
      const result = detectAntiBot(200, realPage);
      expect(result.isBlocked).toBe(false);
    });

    test("should detect Turnstile and hCaptcha signatures", () => {
      const captchaHtml = "<div class='cf-turnstile'></div>";
      expect(detectAntiBot(200, captchaHtml).isBlocked).toBe(true);
    });

    test("should detect widget-less bot interstitials", () => {
      // DataDome / PerimeterX / Akamai render no captcha element, so the
      // DOM-marker pass cannot see them. Their copy is the only signal.
      const interstitials = [
        "<html><body>Please enable JavaScript and cookies to continue</body></html>",
        "<html><body><h1>Checking your browser before accessing</h1></body></html>",
      ];
      for (const html of interstitials) {
        expect(detectAntiBot(200, html).isBlocked).toBe(true);
      }
    });

    test("should NOT block legitimate 200 OK article discussing access denied or security checks", () => {
      const legitArticle = `
        <html>
          <head><title>How to troubleshoot S3 permissions</title></head>
          <body>
            <h1>Resolving Access Denied Errors in AWS</h1>
            <p>If you encounter an access denied response, perform a security check on your IAM roles.</p>
          </body>
        </html>
      `;
      const result = detectAntiBot(200, legitArticle);
      expect(result.isBlocked).toBe(false);
    });
  });

  describe("detectAntiBot captcha widgets on real pages", () => {
    const text = "Rua das Flores, 120, Setor Bueno. Atendimento de segunda a sexta. ".repeat(8);
    const widgets = [
      `<div class="g-recaptcha" data-sitekey="x"></div>`,
      `<div class="h-captcha" data-sitekey="x"></div>`,
      `<div class="cf-turnstile" data-sitekey="x"></div>`,
      `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`,
      // What Turnstile adds to the page once it has rendered (deep mode sees this).
      `<input type="hidden" name="cf-turnstile-response" id="cf-chl-widget-ab12c_response">`,
    ];

    test("a page with real content and a captcha on its form is not a block", () => {
      for (const widget of widgets) {
        const html = `<html><head><title>Contato</title></head><body><h1>Contato</h1><p>${text}</p><form>${widget}</form></body></html>`;
        expect(detectAntiBot(200, html)).toEqual({ isBlocked: false });
      }
    });

    test("the widget alone is still a block, however much script and markup surrounds it", () => {
      const noise = `<script>${"var a = 1; ".repeat(400)}</script><style>${".a{color:red} ".repeat(200)}</style><!-- ${text} --><noscript>${text}</noscript>`;
      for (const widget of widgets) {
        expect(detectAntiBot(200, `<html><head><title>${text}</title></head><body>${noise}<p>One moment</p>${widget}</body></html>`).isBlocked).toBe(true);
      }
    });

    test("a real Cloudflare interstitial is a block even with long copy", () => {
      const html = `<html><body><p>${text}</p><div id="cf-chl-bypass"></div><form id="challenge-form"></form></body></html>`;
      expect(detectAntiBot(200, html).isBlocked).toBe(true);
    });

    test("counting visible text is linear on hostile markup", () => {
      const started = performance.now();
      detectAntiBot(200, `<div class="g-recaptcha"></div>` + "<script ".repeat(200_000));
      detectAntiBot(200, `<div class="g-recaptcha"></div>` + "<!--".repeat(200_000));
      expect(performance.now() - started).toBeLessThan(500);
    });
  });

  describe("RateLimiter", () => {
    test("should throttle requests per domain", async () => {
      const limiter = new RateLimiter(50);
      const url = "https://example.com/test1";

      const start = Date.now();
      await limiter.throttle(url);
      await limiter.throttle(url);
      const duration = Date.now() - start;

      expect(duration).toBeGreaterThanOrEqual(40);
    });
  });

  describe("ProxyManager", () => {
    test("should rotate proxies in round-robin fashion", () => {
      const manager = new ProxyManager(["http://proxy1.com:8080", "http://proxy2.com:8080"]);
      expect(manager.getProxy()).toBe("http://proxy1.com:8080");
      expect(manager.getProxy()).toBe("http://proxy2.com:8080");
      expect(manager.getProxy()).toBe("http://proxy1.com:8080");
    });

    test("should prefer specific proxy if provided", () => {
      const manager = new ProxyManager(["http://proxy1.com:8080"]);
      expect(manager.getProxy("http://override.com:8080")).toBe("http://override.com:8080");
    });
  });

  describe("retryWithBackoff", () => {
    test("does not retry permanent HTTP errors", async () => {
      let calls = 0;
      await expect(
        retryWithBackoff(async () => {
          calls++;
          throw new Error("HTTP 401: Unauthorized");
        }, { maxRetries: 3, initialDelayMs: 1 })
      ).rejects.toThrow("HTTP 401");
      expect(calls).toBe(1);
    });

    test("a 429 or 503 inside a URL is not a retryable status", async () => {
      for (const message of [
        "Redirect to http://localhost:44290/private/area is disallowed by robots.txt",
        "HTTP 404: Not Found on https://shop.example/p/503",
      ]) {
        let calls = 0;
        await expect(
          retryWithBackoff(async () => {
            calls++;
            throw new Error(message);
          }, { maxRetries: 3, initialDelayMs: 1 })
        ).rejects.toThrow(message);
        expect(calls).toBe(1);
      }
      for (const message of ["HTTP 429 Too Many Requests", "503 Service Unavailable", "Anti-Bot protection triggered: HTTP Status 503 (Service Unavailable)"]) {
        let calls = 0;
        await retryWithBackoff(async () => {
          if (++calls === 1) throw new Error(message);
        }, { maxRetries: 3, initialDelayMs: 1 });
        expect(calls).toBe(2);
      }
    });

    test("a dead domain is not retried", async () => {
      let calls = 0;
      await expect(
        retryWithBackoff(async () => {
          calls++;
          throw new Error("getaddrinfo ENOTFOUND gone.example");
        }, { maxRetries: 3, initialDelayMs: 1 })
      ).rejects.toThrow("ENOTFOUND");
      expect(calls).toBe(1);
      // A resolver hiccup is not a dead domain.
      calls = 0;
      await retryWithBackoff(async () => {
        if (++calls === 1) throw new Error("getaddrinfo EAI_AGAIN busy.example");
      }, { maxRetries: 3, initialDelayMs: 1 });
      expect(calls).toBe(2);
    });

    test("waits as long as Retry-After asks, and gives up when it asks for too long", async () => {
      const limited = (retryAfterMs: number) => Object.assign(new Error("HTTP 429: Too Many Requests"), { retryAfterMs });
      let calls = 0;
      const started = performance.now();
      await retryWithBackoff(async () => {
        if (++calls === 1) throw limited(300);
      }, { maxRetries: 3, initialDelayMs: 1 });
      expect(calls).toBe(2);
      expect(performance.now() - started).toBeGreaterThanOrEqual(290);

      calls = 0;
      await expect(
        retryWithBackoff(async () => {
          calls++;
          throw limited(60_000);
        }, { maxRetries: 3, initialDelayMs: 1 })
      ).rejects.toThrow("429");
      expect(calls).toBe(1);
    });

    test("parseRetryAfter reads seconds and HTTP dates", () => {
      const now = Date.parse("Mon, 21 Dec 2026 12:00:00 GMT");
      expect(parseRetryAfter("30", now)).toBe(30_000);
      expect(parseRetryAfter("Mon, 21 Dec 2026 12:00:05 GMT", now)).toBe(5_000);
      expect(parseRetryAfter("Mon, 21 Dec 2026 11:00:00 GMT", now)).toBe(0);
      expect(parseRetryAfter("soon", now)).toBeUndefined();
      expect(parseRetryAfter(null, now)).toBeUndefined();
    });

    test("should succeed on first attempt if no error", async () => {
      let calls = 0;
      const res = await retryWithBackoff(async () => {
        calls++;
        return "success";
      });
      expect(res).toBe("success");
      expect(calls).toBe(1);
    });

    test("should retry until success or max retries exceeded", async () => {
      let calls = 0;
      const res = await retryWithBackoff(
        async () => {
          calls++;
          if (calls < 3) throw new Error("Transient error");
          return "recovered";
        },
        { maxRetries: 3, initialDelayMs: 10, backoffFactor: 1.5 }
      );
      expect(res).toBe("recovered");
      expect(calls).toBe(3);
    });

    test("should throw error if max retries exceeded", async () => {
      let calls = 0;
      expect(
        retryWithBackoff(
          async () => {
            calls++;
            throw new Error("Persistent error");
          },
          { maxRetries: 2, initialDelayMs: 5 }
        )
      ).rejects.toThrow("Persistent error");
    });
  });
});
