/**
 * Injected into the target page via chrome.scripting.executeScript.
 * Waits for either a CSS selector to appear or a fixed delay, then returns
 * the full serialized DOM — including *open* shadow roots, serialized as
 * declarative shadow DOM (<template shadowrootmode="open">).
 *
 * Closed shadow roots cannot be read by user-land JS and are omitted
 * (this is the same constraint Google's crawler runs into).
 *
 * MUST be self-contained (no imports, no outer closures). Runs in MAIN world.
 */
export async function renderPage(input: {
  waitMs?: number;
  waitFor?: string;
  maxWaitMs: number;
  includeShadowDom?: boolean;
}): Promise<{
  html: string;
  error?: string;
  waitedMs: number;
  matched?: boolean;
  shadowRootCount: number;
}> {
  const start = Date.now();
  const includeShadow = input.includeShadowDom !== false;

  // --- Serializer that inlines open shadow roots as declarative templates. ---
  function serializeRoot(): { html: string; shadowRootCount: number } {
    const docEl = document.documentElement;
    if (!docEl) return { html: "", shadowRootCount: 0 };

    if (!includeShadow) {
      return { html: docEl.outerHTML, shadowRootCount: 0 };
    }

    let shadowRootCount = 0;

    // Deep-clone the documentElement, then walk the ORIGINAL tree in lockstep
    // with the clone. For every element in the original that has a shadowRoot,
    // prepend a <template shadowrootmode="..."> into the clone, recursively
    // processing nested shadow roots the same way. Because .cloneNode(true)
    // preserves identical structure, walking via .children is safe as long as
    // we mutate the clone only AFTER recursing into its children.
    const clone = docEl.cloneNode(true) as HTMLElement;

    function processElement(orig: Element, cloneEl: Element): void {
      const origKids = Array.from(orig.children);
      const cloneKids = Array.from(cloneEl.children);
      const n = Math.min(origKids.length, cloneKids.length);
      for (let i = 0; i < n; i++) {
        processElement(origKids[i]!, cloneKids[i]!);
      }
      const sr = (orig as Element & { shadowRoot: ShadowRoot | null }).shadowRoot;
      if (sr) {
        shadowRootCount++;
        const tpl = document.createElement("template");
        tpl.setAttribute("shadowrootmode", sr.mode || "open");
        // Declarative shadow DOM also supports these hints when present.
        if ((sr as ShadowRoot & { delegatesFocus?: boolean }).delegatesFocus) {
          tpl.setAttribute("shadowrootdelegatesfocus", "");
        }
        const slotAssignment = (sr as ShadowRoot & { slotAssignment?: string })
          .slotAssignment;
        if (slotAssignment && slotAssignment !== "named") {
          tpl.setAttribute("shadowrootslotassignment", slotAssignment);
        }
        // Copy every child node of the shadow root (elements, text, comments)
        // into the template, recursing into nested shadow roots.
        for (const sNode of Array.from(sr.childNodes)) {
          const cNode = sNode.cloneNode(true);
          if (cNode.nodeType === 1) {
            processElement(sNode as Element, cNode as Element);
          }
          tpl.content.appendChild(cNode);
        }
        cloneEl.prepend(tpl);
      }
    }

    try {
      processElement(docEl, clone);
    } catch {
      // If anything goes wrong, fall back to outerHTML so callers still get
      // *something* usable.
      return { html: docEl.outerHTML, shadowRootCount };
    }

    const doctype = document.doctype
      ? `<!DOCTYPE ${document.doctype.name}>\n`
      : "";
    return { html: doctype + clone.outerHTML, shadowRootCount };
  }

  try {
    if (input.waitFor) {
      const deadline = start + input.maxWaitMs;
      let found = false;
      while (Date.now() < deadline) {
        // Also search inside open shadow roots for the selector.
        if (
          document.querySelector(input.waitFor) ||
          (includeShadow && deepQuerySelector(input.waitFor))
        ) {
          found = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!found) {
        const { html, shadowRootCount } = serializeRoot();
        return {
          html,
          error: `selector not found within ${input.maxWaitMs}ms: ${input.waitFor}`,
          waitedMs: Date.now() - start,
          matched: false,
          shadowRootCount,
        };
      }
      // If --wait is ALSO set, use it as a post-match settle delay —
      // lets children of the matched element finish hydrating.
      if (input.waitMs && input.waitMs > 0) {
        const remaining = Math.max(0, input.maxWaitMs - (Date.now() - start));
        const settle = Math.min(input.waitMs, remaining);
        if (settle > 0) await new Promise((r) => setTimeout(r, settle));
      }
    } else {
      const waitMs = input.waitMs ?? 1500;
      if (waitMs > 0) {
        const capped = Math.min(waitMs, input.maxWaitMs);
        await new Promise((r) => setTimeout(r, capped));
      }
    }
    const { html, shadowRootCount } = serializeRoot();
    return {
      html,
      waitedMs: Date.now() - start,
      matched: input.waitFor ? true : undefined,
      shadowRootCount,
    };
  } catch (err) {
    const { html, shadowRootCount } = serializeRoot();
    return {
      html,
      error: (err as Error).message,
      waitedMs: Date.now() - start,
      shadowRootCount,
    };
  }

  function deepQuerySelector(sel: string): Element | null {
    function walk(root: Document | ShadowRoot | Element): Element | null {
      const hit = (root as ParentNode).querySelector?.(sel);
      if (hit) return hit;
      const all = (root as ParentNode).querySelectorAll?.("*") ?? [];
      for (const el of Array.from(all)) {
        const sr = (el as Element & { shadowRoot: ShadowRoot | null }).shadowRoot;
        if (sr) {
          const inner = walk(sr);
          if (inner) return inner;
        }
      }
      return null;
    }
    return walk(document);
  }
}
