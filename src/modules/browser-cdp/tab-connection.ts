/**
 * A CDP connection speaking for one browser page, as DevTools expects of
 * `devtools/page/<id>`: commands and events of the page carry no session id.
 *
 * It is a {@link ClientSession} attached to that page alone, with the page's
 * session id left out on the way to the client and put back on the way in.
 * Sessions of frames inside the page keep theirs. The connection ends with the
 * page.
 */

import type { BrowserPage } from "./page-tracker";
import { ClientSession, type ClientMessage, type ClientSessionDeps } from "./client-session";

export class TabConnection {
  private constructor(
    private readonly session: ClientSession,
    private readonly pageSession: string
  ) {}

  /** Attach to the page. Rejects when it is gone. */
  static async open(page: BrowserPage, deps: ClientSessionDeps): Promise<TabConnection> {
    let pageSession: string | null = null;
    const session = new ClientSession({
      ...deps,
      send: (message) => {
        // Until the page is attached, and at browser level, there is nothing for the client.
        if (pageSession === null || message.sessionId === undefined) {
          if (message.method === "Target.detachedFromTarget") deps.hangUp();
          return;
        }
        if (message.sessionId !== pageSession) {
          deps.send(message);
          return;
        }
        const own = { ...message };
        delete own.sessionId;
        deps.send(own);
      },
    });
    try {
      pageSession = await session.attach(page);
    } catch (error) {
      session.close();
      throw error;
    }
    return new TabConnection(session, pageSession);
  }

  handle(message: ClientMessage): Promise<void> {
    return this.session.handle({ sessionId: this.pageSession, ...message });
  }

  close(): void {
    this.session.close();
  }
}
