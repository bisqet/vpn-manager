import { describe, expect, test } from "bun:test";
import {
  renderTransactionalNginxSnippetApplyScript,
  renderTransactionalNginxSnippetRemoveScript,
} from "./relayNginxTransactional";

describe("relayNginxTransactional", () => {
  test("remove script rolls back snippet when nginx -t fails", () => {
    const script = renderTransactionalNginxSnippetRemoveScript({
      snippetPath: "/etc/nginx/snippets/vpn-subs-p2.conf",
    });
    expect(script).toContain(".vpn-manager.bak");
    expect(script).toContain("trap rollback ERR");
    expect(script).toContain("nginx -t");
    expect(script).toContain('mv "$BACKUP" "$SNIPPET"');
    expect(script).toContain("systemctl reload nginx");
    expect(script).toContain("command -v nginx");
  });

  test("apply rolls back snippet when nginx -t fails", () => {
    const script = renderTransactionalNginxSnippetApplyScript({
      snippetPath: "/etc/nginx/snippets/vpn-subs-p2.conf",
      snippetContent: "invalid nginx directive;",
    });
    expect(script).toContain(".vpn-manager.bak");
    expect(script).toContain("trap rollback ERR");
    expect(script).toContain("nginx -t");
    expect(script).toContain('mv "$BACKUP" "$SNIPPET"');
    expect(script).toContain("systemctl reload nginx");
  });
});