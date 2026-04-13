/**
 * The body of this function is serialized (via Function.prototype.toString)
 * and re-parsed inside the target page by chrome.scripting.executeScript.
 *
 * IMPORTANT: must be self-contained — no imports, no outer closures, and
 * ONLY structured-cloneable args / return values.
 */
export async function pageFetch(input: {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  bodyEncoding: "utf8" | "base64";
}): Promise<{
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  bodyEncoding: "utf8" | "base64";
  error?: string;
}> {
  function bytesToBase64(bytes: Uint8Array): string {
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(
        null,
        Array.from(bytes.subarray(i, i + chunk)),
      );
    }
    return btoa(bin);
  }
  function base64ToBytes(b64: string): Uint8Array {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function isProbablyText(contentType: string | null): boolean {
    if (!contentType) return false;
    const ct = contentType.toLowerCase();
    return (
      ct.startsWith("text/") ||
      ct.includes("json") ||
      ct.includes("xml") ||
      ct.includes("javascript") ||
      ct.includes("x-www-form-urlencoded")
    );
  }

  try {
    let body: BodyInit | undefined;
    if (input.body !== undefined) {
      if (input.bodyEncoding === "base64") {
        body = base64ToBytes(input.body);
      } else {
        body = input.body;
      }
    }

    const methodUpper = input.method.toUpperCase();
    const res = await fetch(input.url, {
      method: methodUpper,
      headers: input.headers,
      body:
        methodUpper === "GET" || methodUpper === "HEAD" ? undefined : body,
      credentials: "include",
      redirect: "follow",
      mode: "cors",
    });

    const headersOut: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headersOut[k] = v;
    });

    const buf = new Uint8Array(await res.arrayBuffer());
    const ct = res.headers.get("content-type");
    let bodyStr: string;
    let enc: "utf8" | "base64";
    if (isProbablyText(ct)) {
      try {
        bodyStr = new TextDecoder("utf-8", { fatal: true }).decode(buf);
        enc = "utf8";
      } catch {
        bodyStr = bytesToBase64(buf);
        enc = "base64";
      }
    } else {
      bodyStr = bytesToBase64(buf);
      enc = "base64";
    }

    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      headers: headersOut,
      body: bodyStr,
      bodyEncoding: enc,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      statusText: "",
      headers: {},
      body: "",
      bodyEncoding: "utf8",
      error: (err as Error).message,
    };
  }
}
