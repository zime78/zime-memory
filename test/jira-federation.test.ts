/**
 * jira-mem FULL CRUD federation 라우팅/쓰기 테스트 (M2)
 *
 * 검증 범위:
 *  - memorySave 의 jira 분기: enabled→saveJiraMem / saveJiraMem throw→errorResponse /
 *    !content 가드 / disabled+store:jira→error / tag-only+disabled→fall-through(아래 일반 저장)
 *  - jiraMemService 의 write/CRUD 계약: 비200/타임아웃/disabled 시 throw,
 *    not-found envelope 처리, extractSavedId(평문/envelope/malformed→null)
 *  - 신규 CRUD federation 함수(get/update/delete/hardPurge) success + throw
 *
 * 전략:
 *  - config.jiraMem 은 frozen 이 아니므로 런타임 가변 — enabled/url/apiKey 를 테스트마다 설정.
 *  - global.fetch 를 스텁하여 jira-mem-api 응답을 흉내낸다(네트워크 의존 제거).
 *  - jira-mem-api 응답 형식은 MCP envelope `{content:[{type:"text",text:"<json>"}],isError?}`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { config } from "../src/config.js";
import {
  saveJiraMem,
  getJiraMem,
  updateJiraMem,
  deleteJiraMem,
  hardPurgeJiraMem,
  isJiraMemEnabled,
} from "../src/services/jiraMemService.js";
import { memorySave } from "../src/tools/memorySave.js";

/** 원본 fetch / config 값 보존 — 각 테스트 후 복원 */
const originalFetch = global.fetch;
const originalEnabled = config.jiraMem.enabled;
const originalUrl = config.jiraMem.url;
const originalApiKey = config.jiraMem.apiKey;

/** jira-mem federated 를 활성 상태로 설정한다 (테스트 헬퍼) */
function enableJiraMem(): void {
  config.jiraMem.enabled = true;
  config.jiraMem.url = "http://jira-mem-test:7331";
  config.jiraMem.apiKey = "test-bearer-key";
}

/** jira-mem federated 를 비활성 상태로 설정한다 (테스트 헬퍼) */
function disableJiraMem(): void {
  config.jiraMem.enabled = false;
  config.jiraMem.apiKey = "";
}

/** MCP envelope 형식 응답을 만든다 (jira-mem-api 응답 흉내) */
function envelope(obj: unknown, isError = false): Response {
  const body = { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }], ...(isError ? { isError: true } : {}) };
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

/** global.fetch 를 주어진 핸들러로 스텁한다 */
function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): void {
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    return handler(url, init);
  }) as typeof fetch;
}

/** 각 테스트 종료 후 fetch / config 복원 */
function restore(): void {
  global.fetch = originalFetch;
  config.jiraMem.enabled = originalEnabled;
  config.jiraMem.url = originalUrl;
  config.jiraMem.apiKey = originalApiKey;
}

// ═══════════════════════════════════════════════════════════════════════════
// isJiraMemEnabled — config 반영
// ═══════════════════════════════════════════════════════════════════════════
test("isJiraMemEnabled: enabled→true, disabled→false", () => {
  try {
    enableJiraMem();
    assert.equal(isJiraMemEnabled(), true);
    disableJiraMem();
    assert.equal(isJiraMemEnabled(), false);
  } finally {
    restore();
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// saveJiraMem — write 계약 (throw on 비200/타임아웃/disabled, extractSavedId)
// ═══════════════════════════════════════════════════════════════════════════
test("saveJiraMem: 성공 시 envelope 에서 id 추출", async () => {
  try {
    enableJiraMem();
    stubFetch(() => envelope({ success: true, id: "11111111-1111-1111-1111-111111111111", store: "general" }));
    const r = await saveJiraMem({ content: "hi", title: "t" });
    assert.equal(r.id, "11111111-1111-1111-1111-111111111111");
  } finally {
    restore();
  }
});

test("saveJiraMem: 평문 {id} 형식도 추출", async () => {
  try {
    enableJiraMem();
    stubFetch(() => new Response(JSON.stringify({ id: "22222222-2222-2222-2222-222222222222" }), { status: 200 }));
    const r = await saveJiraMem({ content: "hi" });
    assert.equal(r.id, "22222222-2222-2222-2222-222222222222");
  } finally {
    restore();
  }
});

test("saveJiraMem: id 추출 불가(malformed) → throw", async () => {
  try {
    enableJiraMem();
    stubFetch(() => envelope({ success: true, store: "general" })); // id 없음
    await assert.rejects(() => saveJiraMem({ content: "hi" }), /id 를 추출하지 못했습니다/);
  } finally {
    restore();
  }
});

test("saveJiraMem: 비200 응답 → throw (무음 삼킴 금지)", async () => {
  try {
    enableJiraMem();
    stubFetch(() => new Response("upstream error", { status: 502 }));
    await assert.rejects(() => saveJiraMem({ content: "hi" }), /비200 응답: 502/);
  } finally {
    restore();
  }
});

test("saveJiraMem: 타임아웃(AbortError) → throw", async () => {
  try {
    enableJiraMem();
    stubFetch((_url, init) => {
      // signal abort 를 즉시 흉내내어 AbortError 를 던진다
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal) signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        // abort 를 강제로 트리거
        (init as { signal?: AbortSignal })?.signal?.dispatchEvent?.(new Event("abort"));
        reject(new DOMException("aborted", "AbortError"));
      });
    });
    await assert.rejects(() => saveJiraMem({ content: "hi" }));
  } finally {
    restore();
  }
});

test("saveJiraMem: disabled → throw", async () => {
  try {
    disableJiraMem();
    await assert.rejects(() => saveJiraMem({ content: "hi" }), /비활성 상태/);
  } finally {
    restore();
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// getJiraMem — read 계약
// ═══════════════════════════════════════════════════════════════════════════
test("getJiraMem: 성공 시 found=true + store:jira 주입", async () => {
  try {
    enableJiraMem();
    stubFetch(() => envelope({ id: "abc", title: "T", content: "C", store: "general" }));
    const r = await getJiraMem("33333333-3333-3333-3333-333333333333");
    assert.equal(r.found, true);
    assert.equal(r.payload?.store, "jira");
    assert.equal(r.payload?.title, "T");
  } finally {
    restore();
  }
});

test("getJiraMem: not-found envelope(isError) → found=false (throw 안 함)", async () => {
  try {
    enableJiraMem();
    stubFetch(() => envelope({ success: false, error: "메모리를 찾을 수 없습니다" }, true));
    const r = await getJiraMem("44444444-4444-4444-4444-444444444444");
    assert.equal(r.found, false);
    assert.equal(r.payload, null);
  } finally {
    restore();
  }
});

test("getJiraMem: 비200 → throw", async () => {
  try {
    enableJiraMem();
    stubFetch(() => new Response("nope", { status: 500 }));
    await assert.rejects(() => getJiraMem("55555555-5555-5555-5555-555555555555"), /비200 응답: 500/);
  } finally {
    restore();
  }
});

test("getJiraMem: disabled → throw", async () => {
  try {
    disableJiraMem();
    await assert.rejects(() => getJiraMem("x"), /비활성 상태/);
  } finally {
    restore();
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// updateJiraMem — write 계약
// ═══════════════════════════════════════════════════════════════════════════
test("updateJiraMem: 성공 시 updatedFields 반환", async () => {
  try {
    enableJiraMem();
    stubFetch(() => envelope({ success: true, id: "abc", updatedFields: ["title"] }));
    const r = await updateJiraMem("66666666-6666-6666-6666-666666666666", { title: "new" });
    assert.equal(r.success, true);
    assert.deepEqual(r.updatedFields, ["title"]);
  } finally {
    restore();
  }
});

test("updateJiraMem: not-found → throw (수정 무음 삼킴 금지)", async () => {
  try {
    enableJiraMem();
    stubFetch(() => envelope({ success: false, error: "not found" }, true));
    await assert.rejects(() => updateJiraMem("77777777-7777-7777-7777-777777777777", { title: "x" }), /찾을 수 없습니다/);
  } finally {
    restore();
  }
});

test("updateJiraMem: 비200 → throw", async () => {
  try {
    enableJiraMem();
    stubFetch(() => new Response("err", { status: 503 }));
    await assert.rejects(() => updateJiraMem("id", { title: "x" }), /비200 응답: 503/);
  } finally {
    restore();
  }
});

test("updateJiraMem: disabled → throw", async () => {
  try {
    disableJiraMem();
    await assert.rejects(() => updateJiraMem("id", { title: "x" }), /비활성 상태/);
  } finally {
    restore();
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// deleteJiraMem — soft-delete 계약
// ═══════════════════════════════════════════════════════════════════════════
test("deleteJiraMem: 성공 시 success=true", async () => {
  try {
    enableJiraMem();
    stubFetch(() => envelope({ success: true, id: "abc", syncStatus: "synced" }));
    const r = await deleteJiraMem("88888888-8888-8888-8888-888888888888");
    assert.equal(r.success, true);
  } finally {
    restore();
  }
});

test("deleteJiraMem: not-found envelope → success=false (throw 안 함)", async () => {
  try {
    enableJiraMem();
    stubFetch(() => envelope({ success: false, error: "not found" }, true));
    const r = await deleteJiraMem("99999999-9999-9999-9999-999999999999");
    assert.equal(r.success, false);
  } finally {
    restore();
  }
});

test("deleteJiraMem: 비200 → throw", async () => {
  try {
    enableJiraMem();
    stubFetch(() => new Response("err", { status: 500 }));
    await assert.rejects(() => deleteJiraMem("id"), /비200 응답: 500/);
  } finally {
    restore();
  }
});

test("deleteJiraMem: disabled → throw", async () => {
  try {
    disableJiraMem();
    await assert.rejects(() => deleteJiraMem("id"), /비활성 상태/);
  } finally {
    restore();
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// hardPurgeJiraMem — 영구 제거 계약
// ═══════════════════════════════════════════════════════════════════════════
test("hardPurgeJiraMem: 성공 시 success=true + deletedFrom", async () => {
  try {
    enableJiraMem();
    stubFetch(() => envelope({ success: true, id: "abc", deletedFrom: { qdrant: true }, errors: [] }));
    const r = await hardPurgeJiraMem("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "PURGE");
    assert.equal(r.success, true);
    assert.equal((r.deletedFrom as Record<string, unknown>)?.qdrant, true);
  } finally {
    restore();
  }
});

test("hardPurgeJiraMem: confirm 불일치 → throw (비가역 오발 방지)", async () => {
  try {
    enableJiraMem();
    stubFetch(() => envelope({ success: true }));
    await assert.rejects(() => hardPurgeJiraMem("id", "NOPE"), /confirm:"PURGE"/);
  } finally {
    restore();
  }
});

test("hardPurgeJiraMem: 비200 → throw", async () => {
  try {
    enableJiraMem();
    stubFetch(() => new Response("err", { status: 500 }));
    await assert.rejects(() => hardPurgeJiraMem("id", "PURGE"), /비200 응답: 500/);
  } finally {
    restore();
  }
});

test("hardPurgeJiraMem: disabled → throw", async () => {
  try {
    disableJiraMem();
    await assert.rejects(() => hardPurgeJiraMem("id", "PURGE"), /비활성 상태/);
  } finally {
    restore();
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// memorySave jira 분기 (통합) — enabled / throw / !content / disabled / fall-through
// ═══════════════════════════════════════════════════════════════════════════

/** memorySave 입력의 zod default 를 흉내낸 최소 인자 빌더 (스키마 파싱 없이 직접 호출) */
function saveArgs(overrides: Record<string, unknown>) {
  return {
    content: "issue body",
    store: "general",
    tags: [],
    category: "note",
    priority: "medium",
    status: "published",
    ttl: "permanent",
    pinned: false,
    ...overrides,
    // 스키마 파싱을 거치지 않는 부분 입력이므로 unknown 을 경유해 핸들러 인자 타입으로 단언한다
  } as unknown as Parameters<typeof memorySave>[0];
}

/** MCP envelope 응답 텍스트에서 내부 JSON 을 파싱한다 (memorySave 반환 검증용) */
function parseToolResponse(resp: { content: Array<{ text: string }>; isError?: boolean }) {
  return JSON.parse(resp.content[0].text) as Record<string, unknown>;
}

test("memorySave[jira]: store:jira + enabled → saveJiraMem 호출, store:jira 반환", async () => {
  try {
    enableJiraMem();
    let calledUrl = "";
    stubFetch((url) => {
      calledUrl = url;
      return envelope({ success: true, id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", store: "general" });
    });
    const resp = await memorySave(saveArgs({ store: "jira" }));
    const out = parseToolResponse(resp);
    assert.equal(out.success, true);
    assert.equal(out.store, "jira");
    assert.equal(out.id, "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb");
    assert.match(calledUrl, /memory_save/);
  } finally {
    restore();
  }
});

test("memorySave[jira]: tags:[ITSM-1] + enabled → jira 라우팅, M3 category=reference 전송", async () => {
  try {
    enableJiraMem();
    let sentBody: Record<string, unknown> = {};
    stubFetch((_url, init) => {
      sentBody = JSON.parse(String(init?.body ?? "{}"));
      return envelope({ success: true, id: "cccccccc-cccc-cccc-cccc-cccccccccccc", store: "general" });
    });
    const resp = await memorySave(saveArgs({ tags: ["ITSM-1"], category: "note" }));
    const out = parseToolResponse(resp);
    assert.equal(out.store, "jira");
    // M3: caller 가 category 를 명시하지 않아 default "note" 인 경우 "reference" 로 보정되어야 한다
    assert.equal(sentBody.category, "reference");
  } finally {
    restore();
  }
});

test("memorySave[jira]: 명시적 category(knowledge) 는 그대로 존중", async () => {
  try {
    enableJiraMem();
    let sentBody: Record<string, unknown> = {};
    stubFetch((_url, init) => {
      sentBody = JSON.parse(String(init?.body ?? "{}"));
      return envelope({ success: true, id: "dddddddd-dddd-dddd-dddd-dddddddddddd", store: "general" });
    });
    await memorySave(saveArgs({ store: "jira", category: "knowledge" }));
    assert.equal(sentBody.category, "knowledge");
  } finally {
    restore();
  }
});

test("memorySave[jira]: saveJiraMem throw → errorResponse 노출", async () => {
  try {
    enableJiraMem();
    stubFetch(() => new Response("boom", { status: 500 }));
    const resp = await memorySave(saveArgs({ store: "jira" }));
    assert.equal(resp.isError, true);
    const out = parseToolResponse(resp);
    assert.match(String(out.error), /jira-mem 저장 실패/);
  } finally {
    restore();
  }
});

test("memorySave[jira]: store:jira + content 없음 → !content 가드 errorResponse", async () => {
  try {
    enableJiraMem();
    stubFetch(() => envelope({ success: true, id: "x" }));
    const resp = await memorySave(saveArgs({ store: "jira", content: "" }));
    assert.equal(resp.isError, true);
    const out = parseToolResponse(resp);
    assert.match(String(out.error), /content가 필수/);
  } finally {
    restore();
  }
});

test("memorySave[jira]: store:jira + disabled → 오저장 방지 errorResponse", async () => {
  try {
    disableJiraMem();
    let jiraHit = false;
    stubFetch((url) => {
      if (url.includes("memory_save")) jiraHit = true;
      return envelope({ success: true, id: "x" });
    });
    const resp = await memorySave(saveArgs({ store: "jira" }));
    assert.equal(resp.isError, true);
    const out = parseToolResponse(resp);
    assert.match(String(out.error), /jira store가 요청됐지만/);
    assert.equal(jiraHit, false, "disabled 상태에서 jira-mem-api 를 호출하면 안 된다");
  } finally {
    restore();
  }
});

test("memorySave[jira]: tag-only + disabled → jira 분기 fall-through (jira 에러 아님)", async () => {
  try {
    disableJiraMem();
    let jiraHit = false;
    stubFetch((url) => {
      if (url.includes("memory_save")) jiraHit = true;
      return envelope({ success: true, id: "x" });
    });
    // store=general + tags:[jira] + disabled → jira 분기에서 에러 없이 일반 저장으로 fall-through.
    // 일반 저장은 무거운 의존성(qdrant/embedding)을 타므로 throw 될 수 있으나, 핵심은
    // "jira-disabled 전용 에러를 반환하지 않는다 + jira-mem-api 를 호출하지 않는다" 이다.
    let resp: { content: Array<{ text: string }>; isError?: boolean } | undefined;
    let threw = false;
    try {
      resp = await memorySave(saveArgs({ store: "general", tags: ["jira"] }));
    } catch {
      threw = true; // 일반 저장 경로의 외부 의존성 실패는 fall-through 증거로 충분
    }
    assert.equal(jiraHit, false, "disabled + tag-only 는 jira-mem-api 를 호출하면 안 된다(fall-through)");
    if (!threw && resp) {
      const out = parseToolResponse(resp);
      // fall-through 했다면 jira-disabled 전용 에러 메시지가 아니어야 한다
      assert.doesNotMatch(String(out.error ?? ""), /jira store가 요청됐지만/);
    }
  } finally {
    restore();
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// memorySave jira 분기 — 파일 입력 유실 방지 (jira 라우팅은 텍스트 전용)
// ═══════════════════════════════════════════════════════════════════════════

test("memorySave[jira]: store:jira + fileData → 텍스트 전용 errorResponse, jira-mem 미호출", async () => {
  try {
    enableJiraMem();
    let jiraHit = false;
    stubFetch(() => {
      jiraHit = true;
      return envelope({ success: true, id: "x" });
    });
    const resp = await memorySave(saveArgs({ store: "jira", fileData: "aGVsbG8=", mimeType: "text/plain" }));
    assert.equal(resp.isError, true);
    assert.match(String(parseToolResponse(resp).error), /텍스트 전용/);
    assert.equal(jiraHit, false, "파일 입력은 jira-mem-api 로 보내지 않아야 한다");
  } finally {
    restore();
  }
});

test("memorySave[jira]: store:jira + filePath → 텍스트 전용 errorResponse (disabled 여도 동일)", async () => {
  try {
    disableJiraMem();
    const resp = await memorySave(saveArgs({ store: "jira", filePath: "/tmp/zime-memory-test.txt" }));
    assert.equal(resp.isError, true);
    assert.match(String(parseToolResponse(resp).error), /텍스트 전용/);
  } finally {
    restore();
  }
});

test("memorySave[jira]: store:files + tags:[ITSM-1] + enabled → jira 라우팅 안 함 (files 경로 유지)", async () => {
  try {
    enableJiraMem();
    let jiraHit = false;
    stubFetch(() => {
      jiraHit = true;
      return envelope({ success: true, id: "x" });
    });
    // 과거에는 태그 라우팅으로 jira-mem 에 content 만 저장되고 파일이 조용히 버려졌다.
    // 이제 files 분기로 가며, 필수 파일 필드가 없으므로 files 전용 검증 에러가 나야 한다.
    const resp = await memorySave(saveArgs({ store: "files", tags: ["ITSM-1"] }));
    assert.equal(jiraHit, false, "files store 는 태그로 jira-mem 라우팅되면 안 된다");
    assert.equal(resp.isError, true);
    assert.match(String(parseToolResponse(resp).error), /files store에는 fileData\/filePath/);
  } finally {
    restore();
  }
});
