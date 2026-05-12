import { describe, it, expect } from "vitest";
import { parseHealth } from "../src/parsers/health.js";
import { analyzeMetrics } from "../src/analyzers/metrics.js";
import { analyzeEnv } from "../src/analyzers/env-risk.js";
import { analyzeBeans } from "../src/analyzers/beans.js";

// --- Health Parser Tests ---

describe("parseHealth", () => {
  it("parses healthy application", () => {
    const json = JSON.stringify({
      status: "UP",
      components: {
        db: { status: "UP", details: { database: "PostgreSQL", validationQuery: "isValid()" } },
        diskSpace: { status: "UP", details: { total: 107374182400, free: 53687091200, threshold: 10485760 } },
      },
    });
    const report = parseHealth(json);
    expect(report.overallStatus).toBe("UP");
    expect(report.components).toHaveLength(2);
    expect(report.issues.filter(i => i.severity === "CRITICAL")).toHaveLength(0);
  });

  it("detects DOWN database", () => {
    const json = JSON.stringify({
      status: "DOWN",
      components: {
        db: { status: "DOWN", details: { error: "Connection refused" } },
        diskSpace: { status: "UP", details: { total: 107374182400, free: 53687091200 } },
      },
    });
    const report = parseHealth(json);
    expect(report.overallStatus).toBe("DOWN");
    expect(report.issues.some(i => i.severity === "CRITICAL" && i.component === "db")).toBe(true);
    expect(report.recommendations.some(r => r.includes("Database"))).toBe(true);
  });

  it("detects DOWN redis", () => {
    const json = JSON.stringify({
      status: "DOWN",
      components: {
        redis: { status: "DOWN", details: { error: "REFUSED" } },
      },
    });
    const report = parseHealth(json);
    expect(report.issues.some(i => i.component === "redis")).toBe(true);
    expect(report.recommendations.some(r => r.includes("Redis"))).toBe(true);
  });

  it("detects DOWN mongodb", () => {
    const json = JSON.stringify({
      status: "DOWN",
      components: {
        mongo: { status: "DOWN", details: { error: "Connection refused: localhost/127.0.0.1:27017" } },
      },
    });
    const report = parseHealth(json);
    expect(report.issues.some(i => i.component === "mongo")).toBe(true);
    expect(report.recommendations.some(r => r.includes("MongoDB"))).toBe(true);
  });

  it("detects DOWN cassandra", () => {
    const json = JSON.stringify({
      status: "DOWN",
      components: {
        cassandra: { status: "DOWN", details: { error: "All host(s) tried for query failed" } },
      },
    });
    const report = parseHealth(json);
    expect(report.issues.some(i => i.component === "cassandra")).toBe(true);
    expect(report.recommendations.some(r => r.includes("Cassandra"))).toBe(true);
  });

  it("warns on low disk space even if UP", () => {
    const json = JSON.stringify({
      status: "UP",
      components: {
        diskSpace: { status: "UP", details: { total: 100000000000, free: 10000000000 } },
      },
    });
    const report = parseHealth(json);
    expect(report.issues.some(i => i.severity === "WARNING" && i.component === "diskSpace")).toBe(true);
  });

  it("produces specific recommendation when disk is DOWN with free=0", () => {
    const json = JSON.stringify({
      status: "DOWN",
      components: {
        diskSpace: { status: "DOWN", details: { free: 0, threshold: 10485760 } },
      },
    });
    const report = parseHealth(json);
    // Should produce specific "Free: 0 B, Threshold: 10.0 MB" message, not the generic fallback
    expect(report.recommendations.some(r => r.includes("Free:") && r.includes("Threshold:"))).toBe(true);
  });

  it("does not warn on disk space when total is 0 (avoids NaN/division-by-zero)", () => {
    const json = JSON.stringify({
      status: "UP",
      components: {
        diskSpace: { status: "UP", details: { total: 0, free: 0 } },
      },
    });
    const report = parseHealth(json);
    // total=0 should not produce a warning (avoids division by zero)
    expect(report.issues.filter(i => i.component === "diskSpace" && i.severity === "WARNING")).toHaveLength(0);
  });

  it("handles no components (restricted health endpoint)", () => {
    const json = JSON.stringify({ status: "UP" });
    const report = parseHealth(json);
    expect(report.overallStatus).toBe("UP");
    expect(report.components).toHaveLength(0);
    expect(report.recommendations.some(r => r.includes("show-details"))).toBe(true);
  });

  it("handles invalid JSON", () => {
    const report = parseHealth("not json");
    expect(report.overallStatus).toBe("UNKNOWN");
    expect(report.issues.some(i => i.severity === "CRITICAL")).toBe(true);
  });

  it("handles OUT_OF_SERVICE status", () => {
    const json = JSON.stringify({
      status: "OUT_OF_SERVICE",
      components: {
        custom: { status: "OUT_OF_SERVICE", details: { reason: "maintenance" } },
      },
    });
    const report = parseHealth(json);
    expect(report.overallStatus).toBe("OUT_OF_SERVICE");
    expect(report.issues.some(i => i.severity === "WARNING")).toBe(true);
  });

  it("parses nested components", () => {
    const json = JSON.stringify({
      status: "UP",
      components: {
        db: {
          status: "UP",
          components: {
            primary: { status: "UP", details: { database: "PostgreSQL" } },
            secondary: { status: "DOWN", details: { error: "timeout" } },
          },
        },
      },
    });
    const report = parseHealth(json);
    expect(report.issues.some(i => i.component === "secondary")).toBe(true);
  });

  it("deduplicates recommendations when multiple same-type components fail", () => {
    // Both 'db' and 'dataSource' are DOWN — same recommendation branch fires twice.
    // After deduplication, the Database recommendation should appear exactly once.
    const json = JSON.stringify({
      status: "DOWN",
      components: {
        db: { status: "DOWN", details: { error: "Connection refused" } },
        dataSource: { status: "DOWN", details: { error: "Timeout" } },
      },
    });
    const report = parseHealth(json);
    const dbRecs = report.recommendations.filter(r => r.includes("Database health check failed"));
    expect(dbRecs).toHaveLength(1);
  });
});

// --- Metrics Analyzer Tests ---

describe("analyzeMetrics", () => {
  it("detects high heap utilization", () => {
    const json = JSON.stringify({
      "jvm.memory.used": 900000000,
      "jvm.memory.max": 1000000000,
      "jvm.threads.live": 50,
      "jvm.threads.peak": 60,
      "jvm.threads.daemon": 30,
      "jvm.gc.pause.count": 100,
      "jvm.gc.pause.total": 2.5,
      "jvm.classes.loaded": 10000,
    });
    const report = analyzeMetrics(json);
    expect(report.jvm).not.toBeNull();
    expect(report.jvm!.heapUtilization).toBeGreaterThanOrEqual(0.9);
    expect(report.issues.some(i => i.severity === "CRITICAL" && i.category === "jvm.memory")).toBe(true);
  });

  it("detects high thread count", () => {
    const json = JSON.stringify({
      "jvm.memory.used": 500000000,
      "jvm.memory.max": 1000000000,
      "jvm.threads.live": 600,
      "jvm.threads.peak": 700,
    });
    const report = analyzeMetrics(json);
    expect(report.issues.some(i => i.category === "jvm.threads")).toBe(true);
  });

  it("detects high error rate", () => {
    const json = JSON.stringify({
      "http.server.requests.count": 1000,
      "http.server.requests.error.count": 200,
      "http.server.requests.max": 5000,
    });
    const report = analyzeMetrics(json);
    expect(report.http).not.toBeNull();
    expect(report.http!.errorRate).toBeGreaterThan(0.1);
    expect(report.issues.some(i => i.severity === "CRITICAL" && i.category === "http")).toBe(true);
  });

  it("detects DB pool exhaustion", () => {
    const json = JSON.stringify({
      "hikaricp.connections.active": 9,
      "hikaricp.connections.max": 10,
      "hikaricp.connections.pending": 3,
    });
    const report = analyzeMetrics(json);
    expect(report.issues.some(i => i.category === "db.pool" && i.severity === "CRITICAL")).toBe(true);
  });

  it("detects HikariCP connection acquisition timeouts", () => {
    const json = JSON.stringify({
      "hikaricp.connections.active": 5,
      "hikaricp.connections.max": 10,
      "hikaricp.connections.timeout": 7,
    });
    const report = analyzeMetrics(json);
    expect(report.issues.some(i => i.category === "db.pool" && i.message.includes("timeout"))).toBe(true);
    expect(report.recommendations.some(r => r.includes("starvation"))).toBe(true);
  });

  it("does not warn on zero HikariCP timeouts", () => {
    const json = JSON.stringify({
      "hikaricp.connections.active": 3,
      "hikaricp.connections.max": 10,
      "hikaricp.connections.timeout": 0,
    });
    const report = analyzeMetrics(json);
    expect(report.issues.some(i => i.message.includes("timeout"))).toBe(false);
  });

  it("detects slow GC pauses (avg > 200ms)", () => {
    const json = JSON.stringify({
      "jvm.memory.used": 400000000,
      "jvm.memory.max": 1000000000,
      "jvm.gc.pause.count": 30,
      "jvm.gc.pause.total": 9,
    });
    const report = analyzeMetrics(json);
    // avg pause = (9/30)*1000 = 300ms, exceeds 200ms threshold
    expect(report.issues.some(i => i.category === "jvm.gc" && i.severity === "WARNING")).toBe(true);
    expect(report.recommendations.some(r => r.includes("ZGC") || r.includes("G1"))).toBe(true);
  });

  it("reports no issues for healthy metrics", () => {
    const json = JSON.stringify({
      "jvm.memory.used": 200000000,
      "jvm.memory.max": 1000000000,
      "jvm.threads.live": 30,
    });
    const report = analyzeMetrics(json);
    expect(report.issues.filter(i => i.severity === "CRITICAL")).toHaveLength(0);
  });

  it("handles invalid JSON", () => {
    const report = analyzeMetrics("broken");
    expect(report.issues.some(i => i.severity === "CRITICAL")).toBe(true);
  });

  it("handles Spring Boot measurement format", () => {
    const json = JSON.stringify({
      "jvm.memory.used": {
        measurements: [{ statistic: "VALUE", value: 800000000 }],
      },
      "jvm.memory.max": {
        measurements: [{ statistic: "VALUE", value: 1000000000 }],
      },
    });
    const report = analyzeMetrics(json);
    expect(report.jvm).not.toBeNull();
    expect(report.jvm!.heapUsed).toBe(800000000);
  });

  it("warns on high non-heap usage without configured limit", () => {
    // 250 MB non-heap, no max set (-1 means unlimited)
    const json = JSON.stringify({
      "jvm.memory.used": 200000000,
      "jvm.memory.max": 1000000000,
      "jvm.memory.used.nonheap": 250_000_000,
      "jvm.memory.max.nonheap": -1,
    });
    const report = analyzeMetrics(json);
    expect(report.issues.some(i => i.category === "jvm.memory.nonheap" && i.severity === "WARNING")).toBe(true);
    expect(report.recommendations.some(r => r.includes("MaxMetaspaceSize"))).toBe(true);
  });

  it("reports CRITICAL when non-heap exceeds 500 MB with no limit", () => {
    const json = JSON.stringify({
      "jvm.memory.used": 200000000,
      "jvm.memory.max": 1000000000,
      "jvm.memory.used.nonheap": 550_000_000,
    });
    const report = analyzeMetrics(json);
    expect(report.issues.some(i => i.category === "jvm.memory.nonheap" && i.severity === "CRITICAL")).toBe(true);
    expect(report.recommendations.some(r => r.includes("MaxMetaspaceSize"))).toBe(true);
  });

  it("reports CRITICAL when non-heap utilization exceeds 90% of configured max", () => {
    // 92 MB of 100 MB = 92%
    const json = JSON.stringify({
      "jvm.memory.used": 200000000,
      "jvm.memory.max": 1000000000,
      "jvm.memory.used.nonheap": 92_000_000,
      "jvm.memory.max.nonheap": 100_000_000,
    });
    const report = analyzeMetrics(json);
    expect(report.issues.some(i => i.category === "jvm.memory.nonheap" && i.severity === "CRITICAL")).toBe(true);
  });

  it("does not flag low non-heap usage", () => {
    const json = JSON.stringify({
      "jvm.memory.used": 200000000,
      "jvm.memory.max": 1000000000,
      "jvm.memory.used.nonheap": 80_000_000,
      "jvm.memory.max.nonheap": 256_000_000,
    });
    const report = analyzeMetrics(json);
    expect(report.issues.filter(i => i.category === "jvm.memory.nonheap")).toHaveLength(0);
  });
});

// --- Env Risk Tests ---

describe("analyzeEnv", () => {
  it("detects exposed secrets", () => {
    const json = JSON.stringify({
      propertySources: [
        {
          name: "applicationConfig",
          properties: {
            "spring.datasource.password": { value: "supersecret123" },
            "spring.datasource.url": { value: "jdbc:postgresql://localhost/mydb" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.severity === "CRITICAL" && r.property.includes("password"))).toBe(true);
  });

  it("ignores masked secrets", () => {
    const json = JSON.stringify({
      propertySources: [
        {
          name: "applicationConfig",
          properties: {
            "spring.datasource.password": { value: "******" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.filter(r => r.severity === "CRITICAL")).toHaveLength(0);
  });

  it("flags ddl-auto create-drop", () => {
    const json = JSON.stringify({
      propertySources: [
        {
          name: "applicationConfig",
          properties: {
            "spring.jpa.hibernate.ddl-auto": { value: "create-drop" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.property.includes("ddl-auto"))).toBe(true);
  });

  it("flags H2 console enabled", () => {
    const json = JSON.stringify({
      propertySources: [
        {
          name: "applicationConfig",
          properties: {
            "spring.h2.console.enabled": { value: "true" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.message.includes("H2 console"))).toBe(true);
  });

  it("warns about no active profiles", () => {
    const json = JSON.stringify({
      activeProfiles: [],
      propertySources: [],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.property.includes("profiles"))).toBe(true);
  });

  it("handles invalid JSON", () => {
    const report = analyzeEnv("bad");
    expect(report.risks.some(r => r.severity === "CRITICAL")).toBe(true);
  });

  it("flags exposed all actuator endpoints", () => {
    const json = JSON.stringify({
      activeProfiles: ["production"],
      propertySources: [
        {
          name: "config",
          properties: {
            "management.endpoints.web.exposure.include": { value: "*" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.message.includes("actuator endpoints"))).toBe(true);
  });

  it("flags server.error.include-stacktrace=always", () => {
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [
        {
          name: "config",
          properties: {
            "server.error.include-stacktrace": { value: "always" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.property.includes("include-stacktrace"))).toBe(true);
    expect(report.risks.some(r => r.message.includes("Stack traces"))).toBe(true);
  });

  it("flags spring.devtools.restart.enabled=true", () => {
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [
        {
          name: "config",
          properties: {
            "spring.devtools.restart.enabled": { value: "true" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.property.includes("devtools.restart"))).toBe(true);
    expect(report.risks.some(r => r.message.includes("DevTools"))).toBe(true);
  });

  it("detects OAuth2 client-secret exposure", () => {
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [
        {
          name: "config",
          properties: {
            "spring.security.oauth2.client.registration.github.client-secret": { value: "ghp_realSecretToken123" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.severity === "CRITICAL" && r.property.includes("client-secret"))).toBe(true);
  });

  it("does not flag complete Spring EL placeholder as a secret", () => {
    // ${DB_PASSWORD} is a Spring EL reference — the actual value is resolved at runtime
    // from an environment variable or config server. Actuator sometimes shows the raw
    // placeholder before resolution. This must not trigger a false CRITICAL.
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [
        {
          name: "applicationConfig",
          properties: {
            "spring.datasource.password": { value: "${DB_PASSWORD}" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.filter(r => r.severity === "CRITICAL" && r.property.includes("password"))).toHaveLength(0);
  });

  it("does not flag Spring EL placeholder with default value as a secret", () => {
    // ${DB_PASSWORD:changeit} is a complete Spring EL expression — skip it.
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [
        {
          name: "applicationConfig",
          properties: {
            "spring.datasource.password": { value: "${DB_PASSWORD:changeit}" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.filter(r => r.severity === "CRITICAL" && r.property.includes("password"))).toHaveLength(0);
  });

  it("flags partial placeholder with trailing content as a secret", () => {
    // "${VAR}extratext" starts with ${ but is not a pure reference — the trailing content
    // may be literal credential material. This should still trigger CRITICAL.
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [
        {
          name: "applicationConfig",
          properties: {
            "spring.datasource.password": { value: "${DB_PASSWORD}extra" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.severity === "CRITICAL" && r.property.includes("password"))).toBe(true);
  });
});

// --- Beans Analyzer Tests ---

describe("analyzeBeans", () => {
  it("detects circular dependencies", () => {
    const json = JSON.stringify({
      contexts: {
        application: {
          beans: {
            serviceA: { scope: "singleton", type: "com.example.ServiceA", dependencies: ["serviceB"] },
            serviceB: { scope: "singleton", type: "com.example.ServiceB", dependencies: ["serviceA"] },
          },
        },
      },
    });
    const report = analyzeBeans(json);
    expect(report.totalBeans).toBe(2);
    expect(report.issues.some(i => i.message.includes("Circular dependency"))).toBe(true);
  });

  it("detects scope mismatch", () => {
    const json = JSON.stringify({
      contexts: {
        application: {
          beans: {
            singletonService: { scope: "singleton", type: "com.example.Single", dependencies: ["prototypeBean"] },
            prototypeBean: { scope: "prototype", type: "com.example.Proto", dependencies: [] },
          },
        },
      },
    });
    const report = analyzeBeans(json);
    expect(report.issues.some(i => i.message.includes("Singleton") && i.message.includes("prototype"))).toBe(true);
  });

  it("detects request-scoped bean injected into singleton", () => {
    const json = JSON.stringify({
      contexts: {
        application: {
          beans: {
            singletonController: { scope: "singleton", type: "com.example.Controller", dependencies: ["currentUser"] },
            currentUser: { scope: "request", type: "com.example.CurrentUser", dependencies: [] },
          },
        },
      },
    });
    const report = analyzeBeans(json);
    expect(report.issues.some(i => i.message.includes("request-scoped") || i.message.includes("request"))).toBe(true);
    expect(report.recommendations.some(r => r.includes("proxyMode") || r.includes("ScopedProxyMode"))).toBe(true);
  });

  it("detects session-scoped bean injected into singleton", () => {
    const json = JSON.stringify({
      contexts: {
        application: {
          beans: {
            cartService: { scope: "singleton", type: "com.example.CartService", dependencies: ["shoppingCart"] },
            shoppingCart: { scope: "session", type: "com.example.ShoppingCart", dependencies: [] },
          },
        },
      },
    });
    const report = analyzeBeans(json);
    expect(report.issues.some(i => i.message.includes("session"))).toBe(true);
    expect(report.recommendations.some(r => r.includes("shoppingCart"))).toBe(true);
  });

  it("flags high dependency count", () => {
    const deps = Array.from({ length: 12 }, (_, i) => `dep${i}`);
    const beans: Record<string, unknown> = {
      godObject: { scope: "singleton", type: "com.example.GodService", dependencies: deps },
    };
    for (const dep of deps) {
      beans[dep] = { scope: "singleton", type: "com.example.Dep", dependencies: [] };
    }
    const json = JSON.stringify({ contexts: { application: { beans } } });
    const report = analyzeBeans(json);
    expect(report.issues.some(i => i.message.includes(">10 dependencies"))).toBe(true);
  });

  it("handles empty beans", () => {
    const json = JSON.stringify({ contexts: { application: { beans: {} } } });
    const report = analyzeBeans(json);
    expect(report.totalBeans).toBe(0);
    expect(report.issues).toHaveLength(0);
  });

  it("handles invalid JSON", () => {
    const report = analyzeBeans("nope");
    expect(report.issues.some(i => i.severity === "CRITICAL")).toBe(true);
  });

  it("reports no issues for clean bean graph", () => {
    const json = JSON.stringify({
      contexts: {
        application: {
          beans: {
            controller: { scope: "singleton", type: "com.example.Controller", dependencies: ["service"] },
            service: { scope: "singleton", type: "com.example.Service", dependencies: ["repository"] },
            repository: { scope: "singleton", type: "com.example.Repository", dependencies: [] },
          },
        },
      },
    });
    const report = analyzeBeans(json);
    expect(report.totalBeans).toBe(3);
    expect(report.issues.filter(i => i.severity === "CRITICAL" || i.severity === "WARNING")).toHaveLength(0);
  });

  it("counts beans across multiple contexts", () => {
    const json = JSON.stringify({
      contexts: {
        application: {
          beans: {
            bean1: { scope: "singleton", type: "a.B", dependencies: [] },
          },
        },
        child: {
          beans: {
            bean2: { scope: "singleton", type: "a.C", dependencies: [] },
          },
        },
      },
    });
    const report = analyzeBeans(json);
    expect(report.totalBeans).toBe(2);
    expect(report.contexts).toContain("application");
    expect(report.contexts).toContain("child");
  });

  it("detects three-node circular dependency chain", () => {
    // A → B → C → A
    const json = JSON.stringify({
      contexts: {
        application: {
          beans: {
            serviceA: { scope: "singleton", type: "com.example.ServiceA", dependencies: ["serviceB"] },
            serviceB: { scope: "singleton", type: "com.example.ServiceB", dependencies: ["serviceC"] },
            serviceC: { scope: "singleton", type: "com.example.ServiceC", dependencies: ["serviceA"] },
          },
        },
      },
    });
    const report = analyzeBeans(json);
    expect(report.issues.some(i => i.message.includes("Circular dependency"))).toBe(true);
    const cycleIssues = report.issues.filter(i => i.message.includes("Circular dependency"));
    // All three beans must appear in the reported cycle
    const involvedBeans = cycleIssues.flatMap(i => i.beans);
    expect(involvedBeans).toContain("serviceA");
    expect(involvedBeans).toContain("serviceB");
    expect(involvedBeans).toContain("serviceC");
  });

  it("does not duplicate the same cycle detected from different starting nodes", () => {
    // A → B → A is the same cycle regardless of which node the DFS starts from
    const json = JSON.stringify({
      contexts: {
        application: {
          beans: {
            alpha: { scope: "singleton", type: "com.example.Alpha", dependencies: ["beta"] },
            beta: { scope: "singleton", type: "com.example.Beta", dependencies: ["alpha"] },
          },
        },
      },
    });
    const report = analyzeBeans(json);
    const cycleIssues = report.issues.filter(i => i.message.includes("Circular dependency"));
    expect(cycleIssues).toHaveLength(1);
  });
});

// --- Health DOWN component tests (mail, elasticsearch, rabbit) ---

describe("parseHealth — additional DOWN components", () => {
  it("detects DOWN mail server", () => {
    const json = JSON.stringify({
      status: "DOWN",
      components: {
        mail: { status: "DOWN", details: { error: "Connection timed out: mail.example.com/25" } },
      },
    });
    const report = parseHealth(json);
    expect(report.issues.some(i => i.severity === "CRITICAL" && i.component === "mail")).toBe(true);
    expect(report.recommendations.some(r => r.includes("SMTP") || r.includes("spring.mail"))).toBe(true);
  });

  it("detects DOWN elasticsearch cluster", () => {
    const json = JSON.stringify({
      status: "DOWN",
      components: {
        elasticsearch: { status: "DOWN", details: { error: "Connection refused: localhost/9200" } },
      },
    });
    const report = parseHealth(json);
    expect(report.issues.some(i => i.severity === "CRITICAL" && i.component === "elasticsearch")).toBe(true);
    expect(report.recommendations.some(r => r.includes("Elasticsearch") || r.includes("spring.elasticsearch"))).toBe(true);
  });

  it("detects DOWN RabbitMQ broker", () => {
    const json = JSON.stringify({
      status: "DOWN",
      components: {
        rabbit: { status: "DOWN", details: { error: "Connection refused: localhost/5672" } },
      },
    });
    const report = parseHealth(json);
    expect(report.issues.some(i => i.severity === "CRITICAL" && i.component === "rabbit")).toBe(true);
    expect(report.recommendations.some(r => r.includes("RabbitMQ") || r.includes("spring.rabbitmq"))).toBe(true);
  });
});

// --- Edge Case Tests ---

describe("parseHealth — edge cases", () => {
  it("handles empty JSON object", () => {
    const report = parseHealth("{}");
    expect(report.overallStatus).toBe("UNKNOWN");
  });

  it("handles UNKNOWN status explicitly", () => {
    const json = JSON.stringify({
      status: "UNKNOWN",
      components: { custom: { status: "UNKNOWN" } },
    });
    const report = parseHealth(json);
    expect(report.overallStatus).toBe("UNKNOWN");
  });
});

describe("analyzeMetrics — edge cases", () => {
  it("handles empty JSON object", () => {
    const report = analyzeMetrics("{}");
    expect(report.jvm).toBeNull();
    expect(report.http).toBeNull();
  });

  it("handles metrics with zero memory max (avoids division by zero)", () => {
    const json = JSON.stringify({
      "jvm.memory.used": 0,
      "jvm.memory.max": 0,
    });
    const report = analyzeMetrics(json);
    // Should not crash or produce NaN/Infinity
    expect(report.issues.every(i => !i.message.includes("NaN"))).toBe(true);
  });

  it("extracts per-endpoint metrics from http.server.requests.by.uri", () => {
    const json = JSON.stringify({
      "http.server.requests.count": 500,
      "http.server.requests.by.uri": [
        { uri: "/api/users", method: "GET", count: 300, meanMs: 45.2, maxMs: 250, errorCount: 5 },
        { uri: "/api/orders", method: "POST", count: 150, meanMs: 120.5, maxMs: 800, errorCount: 10 },
        { uri: "/health", method: "GET", count: 50, meanMs: 2.1, maxMs: 10, errorCount: 0 },
      ],
    });
    const report = analyzeMetrics(json);
    expect(report.http).not.toBeNull();
    expect(report.http!.endpoints).toHaveLength(3);
    expect(report.http!.endpoints[0].uri).toBe("/api/users");
    expect(report.http!.endpoints[0].count).toBe(300);
    expect(report.http!.endpoints[0].meanMs).toBe(45.2);
    expect(report.http!.endpoints[1].uri).toBe("/api/orders");
    expect(report.http!.endpoints[1].errorCount).toBe(10);
    expect(report.http!.endpoints[2].uri).toBe("/health");
  });

  it("handles missing http.server.requests.by.uri gracefully", () => {
    const json = JSON.stringify({
      "http.server.requests.count": 100,
    });
    const report = analyzeMetrics(json);
    expect(report.http).not.toBeNull();
    expect(report.http!.endpoints).toHaveLength(0);
  });

  it("handles HikariCP connections.pending as null", () => {
    const json = JSON.stringify({
      "hikaricp.connections.active": 5,
      "hikaricp.connections.max": 10,
    });
    const report = analyzeMetrics(json);
    // Should not produce a pending connections warning when key is absent
    expect(report.issues.some(i => i.message.includes("waiting for a database connection"))).toBe(false);
  });

  it("detects JDBC connection pool exhaustion using jdbc.connections.* fallback names", () => {
    // Non-HikariCP setups (e.g. Tomcat JDBC pool) report under jdbc.connections.* names
    const json = JSON.stringify({
      "jdbc.connections.active": 9,
      "jdbc.connections.max": 10,
    });
    const report = analyzeMetrics(json);
    expect(report.issues.some(i => i.category === "db.pool" && i.severity === "CRITICAL")).toBe(true);
    expect(report.recommendations.some(r => r.includes("pool-size") || r.includes("pool size") || r.includes("maximum-pool-size"))).toBe(true);
  });

  it("does not raise a heap CRITICAL when jvm.memory.max is absent from payload", () => {
    // Some metric scrapers include jvm.memory.used without jvm.memory.max.
    // The previous fallback was ?? 1 (one byte), making utilization = ~used_bytes
    // and triggering a bogus CRITICAL. The correct fallback is 0 so the guard
    // sets utilization to 0 and no alert fires.
    const json = JSON.stringify({
      "jvm.memory.used": 900000000,
    });
    const report = analyzeMetrics(json);
    expect(report.jvm).not.toBeNull();
    expect(report.issues.filter(i => i.category === "jvm.memory" && i.severity === "CRITICAL")).toHaveLength(0);
    expect(report.issues.every(i => !i.message.includes("90000000000"))).toBe(true);
  });

  it("warns when HikariCP connections.pending is non-zero", () => {
    const json = JSON.stringify({
      "hikaricp.connections.active": 5,
      "hikaricp.connections.max": 10,
      "hikaricp.connections.pending": 3,
    });
    const report = analyzeMetrics(json);
    expect(report.issues.some(i => i.message.includes("3 threads waiting"))).toBe(true);
  });

  it("warns on extremely high max HTTP latency", () => {
    const json = JSON.stringify({
      "http.server.requests.count": 100,
      "http.server.requests.max": 15000,
    });
    const report = analyzeMetrics(json);
    expect(report.issues.some(i => i.category === "http.latency")).toBe(true);
    expect(report.recommendations.some(r => r.includes("slowest endpoints"))).toBe(true);
  });

  it("handles Spring Boot measurement format for JVM metrics", () => {
    const json = JSON.stringify({
      "jvm.memory.used": {
        measurements: [{ statistic: "VALUE", value: 500000000 }],
      },
      "jvm.memory.max": {
        measurements: [{ statistic: "VALUE", value: 1000000000 }],
      },
    });
    const report = analyzeMetrics(json);
    expect(report.jvm).not.toBeNull();
    expect(report.jvm!.heapUsed).toBe(500000000);
    expect(report.jvm!.heapMax).toBe(1000000000);
    expect(report.jvm!.heapUtilization).toBe(0.5);
  });
});

describe("analyzeEnv — edge cases", () => {
  it("handles empty property sources", () => {
    const json = JSON.stringify({ propertySources: [] });
    const report = analyzeEnv(json);
    // No crashes, might flag no active profiles
    expect(Array.isArray(report.risks)).toBe(true);
  });

  it("handles property source without properties key", () => {
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [{ name: "empty" }],
    });
    const report = analyzeEnv(json);
    expect(Array.isArray(report.risks)).toBe(true);
  });
});

describe("analyzeBeans — edge cases", () => {
  it("detects 3-node circular dependency (A→B→C→A)", () => {
    const json = JSON.stringify({
      contexts: {
        application: {
          beans: {
            serviceA: { scope: "singleton", type: "com.A", dependencies: ["serviceB"] },
            serviceB: { scope: "singleton", type: "com.B", dependencies: ["serviceC"] },
            serviceC: { scope: "singleton", type: "com.C", dependencies: ["serviceA"] },
          },
        },
      },
    });
    const report = analyzeBeans(json);
    expect(report.issues.some(i => i.message.includes("Circular"))).toBe(true);
  });

  it("handles beans with empty dependencies array", () => {
    const json = JSON.stringify({
      contexts: {
        application: {
          beans: {
            solo: { scope: "singleton", type: "com.Solo", dependencies: [] },
          },
        },
      },
    });
    const report = analyzeBeans(json);
    expect(report.totalBeans).toBe(1);
    expect(report.issues).toHaveLength(0);
  });
});

// --- Integration Test ---

describe("full actuator analysis", () => {
  it("analyzes a troubled application", () => {
    // Health: DB down
    const health = parseHealth(JSON.stringify({
      status: "DOWN",
      components: {
        db: { status: "DOWN", details: { error: "Connection refused" } },
        diskSpace: { status: "UP", details: { total: 100000000000, free: 5000000000 } },
      },
    }));
    expect(health.overallStatus).toBe("DOWN");
    expect(health.issues.filter(i => i.severity === "CRITICAL").length).toBeGreaterThanOrEqual(1);

    // Metrics: high heap, pool exhaustion
    const metrics = analyzeMetrics(JSON.stringify({
      "jvm.memory.used": 950000000,
      "jvm.memory.max": 1000000000,
      "hikaricp.connections.active": 10,
      "hikaricp.connections.max": 10,
    }));
    expect(metrics.issues.filter(i => i.severity === "CRITICAL").length).toBeGreaterThanOrEqual(2);

    // Env: secrets exposed
    const env = analyzeEnv(JSON.stringify({
      activeProfiles: [],
      propertySources: [{
        name: "config",
        properties: {
          "spring.datasource.password": { value: "plaintext_password" },
          "spring.jpa.hibernate.ddl-auto": { value: "create" },
        },
      }],
    }));
    expect(env.risks.filter(r => r.severity === "CRITICAL").length).toBeGreaterThanOrEqual(1);

    // Beans: circular dependency
    const beans = analyzeBeans(JSON.stringify({
      contexts: { application: { beans: {
        a: { scope: "singleton", type: "A", dependencies: ["b"] },
        b: { scope: "singleton", type: "B", dependencies: ["a"] },
      }}},
    }));
    expect(beans.issues.some(i => i.message.includes("Circular"))).toBe(true);
  });
});

describe("analyzeMetrics — TOTAL_TIME statistic", () => {
  it("handles TOTAL_TIME statistic for GC pause metrics", () => {
    // Spring Boot /metrics/jvm.gc.pause uses TOTAL_TIME statistic, not VALUE
    const json = JSON.stringify({
      "jvm.memory.used": 400000000,
      "jvm.memory.max": 1000000000,
      "jvm.gc.pause.count": {
        measurements: [{ statistic: "COUNT", value: 30 }],
      },
      "jvm.gc.pause.total": {
        measurements: [{ statistic: "TOTAL_TIME", value: 9 }],
      },
    });
    const report = analyzeMetrics(json);
    expect(report.jvm).not.toBeNull();
    // avg pause = (9/30)*1000 = 300ms — should trigger GC warning
    expect(report.issues.some(i => i.category === "jvm.gc" && i.severity === "WARNING")).toBe(true);
    expect(report.recommendations.some(r => r.includes("ZGC") || r.includes("G1"))).toBe(true);
  });

  it("TOTAL_TIME statistic ignored when gc.pause.total > 5 but count is 0", () => {
    // GC issue only fires when both total > 5 AND count > 0
    const json = JSON.stringify({
      "jvm.memory.used": 300000000,
      "jvm.memory.max": 1000000000,
      "jvm.gc.pause.count": {
        measurements: [{ statistic: "COUNT", value: 0 }],
      },
      "jvm.gc.pause.total": {
        measurements: [{ statistic: "TOTAL_TIME", value: 10 }],
      },
    });
    const report = analyzeMetrics(json);
    expect(report.issues.some(i => i.category === "jvm.gc")).toBe(false);
  });
});

describe("analyzeEnv — sql.init.mode check", () => {
  it("flags spring.sql.init.mode=always", () => {
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [
        {
          name: "applicationConfig",
          properties: {
            "spring.sql.init.mode": { value: "always" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.property === "spring.sql.init.mode")).toBe(true);
    expect(report.risks.some(r => r.message.includes("every startup"))).toBe(true);
  });

  it("does not flag spring.sql.init.mode=never", () => {
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [
        {
          name: "applicationConfig",
          properties: {
            "spring.sql.init.mode": { value: "never" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.property === "spring.sql.init.mode")).toBe(false);
  });
});

describe("analyzeEnv — open-in-view check", () => {
  it("flags spring.jpa.open-in-view=true", () => {
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [
        {
          name: "applicationConfig",
          properties: {
            "spring.jpa.open-in-view": { value: "true" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.property === "spring.jpa.open-in-view")).toBe(true);
    expect(report.risks.some(r => r.message.includes("N+1"))).toBe(true);
  });

  it("does not flag spring.jpa.open-in-view=false", () => {
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [
        {
          name: "applicationConfig",
          properties: {
            "spring.jpa.open-in-view": { value: "false" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.property === "spring.jpa.open-in-view")).toBe(false);
  });
});

describe("analyzeEnv — pwd/passphrase secret detection", () => {
  it("flags db.pwd as an unmasked secret", () => {
    // db.pwd is a common shorthand for database password, especially in older
    // Spring apps and third-party connection pool configs.
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [
        {
          name: "applicationConfig",
          properties: {
            "db.pwd": { value: "s3cr3t_value" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.property === "db.pwd" && r.severity === "CRITICAL")).toBe(true);
  });

  it("flags ssh.passphrase as an unmasked secret", () => {
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [
        {
          name: "applicationConfig",
          properties: {
            "ssh.passphrase": { value: "my_key_passphrase" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.property === "ssh.passphrase" && r.severity === "CRITICAL")).toBe(true);
  });

  it("does not confuse 'updated' or 'password' with pwd pattern", () => {
    // The \bpwd\b word-boundary pattern must not match substrings like 'updated'
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [
        {
          name: "applicationConfig",
          properties: {
            "app.last-updated": { value: "2024-01-01" },
          },
        },
      ],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.property === "app.last-updated")).toBe(false);
  });
});

describe("analyzeMetrics — GC pause with low total but high average", () => {
  it("warns on high average GC pause even when total pause time is under 5 seconds", () => {
    // 3 pauses of ~1s each → total 3s (was previously below the gcPauseTotal > 5 guard),
    // but avg 1000ms is far above the 200ms threshold and must be reported.
    const json = JSON.stringify({
      "jvm.memory.used": 400000000,
      "jvm.memory.max": 1000000000,
      "jvm.gc.pause.count": {
        measurements: [{ statistic: "COUNT", value: 3 }],
      },
      "jvm.gc.pause.total": {
        measurements: [{ statistic: "TOTAL_TIME", value: 3.0 }],
      },
    });
    const report = analyzeMetrics(json);
    expect(report.jvm).not.toBeNull();
    expect(report.issues.some(i => i.category === "jvm.gc" && i.severity === "WARNING")).toBe(true);
    expect(report.recommendations.some(r => r.includes("ZGC") || r.includes("G1"))).toBe(true);
  });

  it("does not warn when GC pause average is under 200ms", () => {
    // Many short pauses — average well below the 200ms threshold
    const json = JSON.stringify({
      "jvm.memory.used": 400000000,
      "jvm.memory.max": 1000000000,
      "jvm.gc.pause.count": {
        measurements: [{ statistic: "COUNT", value: 100 }],
      },
      "jvm.gc.pause.total": {
        measurements: [{ statistic: "TOTAL_TIME", value: 5.0 }],
      },
    });
    // avg = (5/100)*1000 = 50ms — no warning expected
    const report = analyzeMetrics(json);
    expect(report.issues.some(i => i.category === "jvm.gc")).toBe(false);
  });
});

describe("analyzeBeans — self-referential dependency", () => {
  it("detects a bean that lists itself as a dependency", () => {
    // Spring Boot prevents self-injection at startup, but the cycle detector
    // should still report it if it appears in the beans payload.
    const json = JSON.stringify({
      contexts: {
        application: {
          beans: {
            selfRef: { scope: "singleton", type: "com.example.SelfRef", dependencies: ["selfRef"] },
          },
        },
      },
    });
    const report = analyzeBeans(json);
    expect(report.issues.some(i => i.message.includes("Circular dependency"))).toBe(true);
    expect(report.issues.some(i => i.beans.includes("selfRef"))).toBe(true);
  });
});

describe("analyzeBeans — non-string field coercions", () => {
  it("defaults scope to singleton when value is a non-string", () => {
    // Malformed actuator output can return scope as a number (e.g. some proxy wrappers
    // serialize Java enum ordinals). The as-cast coercion would silently store 0 as scope,
    // breaking the 'scope === "prototype"' mismatch check downstream.
    const json = JSON.stringify({
      contexts: {
        application: {
          beans: {
            weirdBean: { scope: 0, type: 42, dependencies: ["realDep"], resource: true },
            realDep: { scope: "singleton", type: "com.Dep", dependencies: [] },
          },
        },
      },
    });
    const report = analyzeBeans(json);
    expect(report.totalBeans).toBe(2);
    const weird = report.beans.find(b => b.name === "weirdBean");
    expect(weird).toBeDefined();
    expect(weird!.scope).toBe("singleton");
    expect(weird!.type).toBe("unknown");
    expect(weird!.resource).toBeNull();
  });

  it("filters non-string entries out of dependencies array", () => {
    // A dependency array with mixed types should only keep string entries so
    // that downstream graph traversal never sees non-string node names.
    const json = JSON.stringify({
      contexts: {
        application: {
          beans: {
            mixedDeps: { scope: "singleton", type: "com.Mixed", dependencies: ["validDep", 99, null, "anotherDep"] },
            validDep: { scope: "singleton", type: "com.Valid", dependencies: [] },
            anotherDep: { scope: "singleton", type: "com.Another", dependencies: [] },
          },
        },
      },
    });
    const report = analyzeBeans(json);
    const mixed = report.beans.find(b => b.name === "mixedDeps");
    expect(mixed).toBeDefined();
    expect(mixed!.dependencies).toEqual(["validDep", "anotherDep"]);
  });
});

describe("analyzeEnv — auth pattern narrowing", () => {
  it("does not flag auth.enabled as a secret", () => {
    // /auth/i was too broad and produced CRITICAL false positives for boolean
    // config flags like app.auth.enabled or spring.security.oauth2.*.enabled.
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [{
        name: "applicationConfig",
        properties: {
          "app.auth.enabled": { value: "true" },
          "app.auth.provider": { value: "oauth2" },
        },
      }],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.property === "app.auth.enabled" && r.severity === "CRITICAL")).toBe(false);
    expect(report.risks.some(r => r.property === "app.auth.provider" && r.severity === "CRITICAL")).toBe(false);
  });

  it("flags auth.key and auth_key as unmasked secrets", () => {
    // auth_key / auth.key are genuine credential properties not covered by other
    // patterns (/token/, /secret/, /password/, etc.) and must remain detectable.
    const json = JSON.stringify({
      activeProfiles: ["prod"],
      propertySources: [{
        name: "applicationConfig",
        properties: {
          "service.auth.key": { value: "live_abc123xyz" },
          "integration.auth_key": { value: "sk-very-real-key" },
        },
      }],
    });
    const report = analyzeEnv(json);
    expect(report.risks.some(r => r.property === "service.auth.key" && r.severity === "CRITICAL")).toBe(true);
    expect(report.risks.some(r => r.property === "integration.auth_key" && r.severity === "CRITICAL")).toBe(true);
  });
});

describe("analyzeMetrics — mixed flat and measurement format", () => {
  it("handles a payload where some metrics are flat numbers and others use Spring Boot measurement format", () => {
    // Real payloads assembled from multiple /metrics scrapes can mix formats.
    // getMetric() supports both paths; this test exercises both in a single call.
    const json = JSON.stringify({
      "jvm.memory.used": 900000000,
      "jvm.memory.max": { measurements: [{ statistic: "VALUE", value: 1000000000 }] },
      "jvm.threads.live": 120,
      "jvm.gc.pause.count": { measurements: [{ statistic: "COUNT", value: 20 }] },
      "jvm.gc.pause.total": 6.0,
    });
    const report = analyzeMetrics(json);
    expect(report.jvm).not.toBeNull();
    expect(report.jvm!.heapUsed).toBe(900000000);
    expect(report.jvm!.heapMax).toBe(1000000000);
    expect(report.jvm!.heapUtilization).toBeCloseTo(0.9, 5);
    expect(report.jvm!.threadCount).toBe(120);
    expect(report.jvm!.gcPauseCount).toBe(20);
    expect(report.jvm!.gcPauseTotal).toBe(6.0);
    // avg = (6/20)*1000 = 300ms → should warn
    expect(report.issues.some(i => i.category === "jvm.gc" && i.severity === "WARNING")).toBe(true);
  });
});
