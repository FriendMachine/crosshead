// OMP extension source that saves each request once.
//
// OMP fires `context` and `turn_end` around every model call, so one request with 50 tool calls fires
// them 50 times. It also fires `context` for its own side requests (session titles, next-message
// predictions). Only a message the user sent is preceded by `before_agent_start`, and only `agent_end`
// marks the end of the request. `agent_end` lists the whole session, so its messages are never archived.
export const OMP_TURN_LIFECYCLE_START = '  pi.on("context", async (event, ctx) => {';
export const OMP_TURN_LIFECYCLE_END = '  pi.registerCommand("onlybots-status", {';

export const OMP_TURN_LIFECYCLE_SOURCE = String.raw`  let promptPending = false;
  let lastUserKey = null;
  let saving = Promise.resolve();

  const userMessages = (messages) =>
    (Array.isArray(messages) ? messages : []).flatMap((message, index) => {
      if (message?.role !== "user") return [];
      const text = stripInjectedContextFromText(textFromContent(message.content));
      return text.trim().length > 0 ? [{ index, text, key: JSON.stringify([message.timestamp ?? null, text]) }] : [];
    });

  const finishTurn = async (ctx, interrupted) => {
    promptPending = false;
    const completed = activeTurn;
    activeTurn = null;
    if (!completed) return;
    const stopped = interrupted || completed.stopReason === "aborted";
    const failed = completed.stopReason === "error";
    try {
      const prepared = await completed.prepared;
      await getRuntime(ctx).completeTurn({
        turnId: completed.turnId,
        packId: prepared?.packId ?? null,
        goal: completed.prompt,
        // The daemon treats this wording as a lifecycle notice, not a finding.
        summary: completed.reply || (stopped || failed ? "Failed a hooked turn." : "Completed a hooked turn."),
        transcript: [
          ...completed.users.map((content) => ({ role: "user", content })),
          ...(completed.reply ? [{ role: "assistant", content: completed.reply }] : []),
        ],
        taskSucceeded: failed ? false : stopped ? null : true,
      });
      trace("runtime.completeTurn.ok", { turnId: completed.turnId });
    } catch (error) {
      trace("runtime.completeTurn.error", {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : null,
      });
    }
  };

  pi.on("before_agent_start", async () => {
    promptPending = true;
  });

  pi.on("agent_start", async () => {
    promptPending = true;
  });

  pi.on("context", async (event, ctx) => {
    trace("event.context", {
      cwd: ctx.cwd,
      messages: Array.isArray(event.messages) ? event.messages.length : null,
    });
    const users = userMessages(event.messages);
    if (users.length === 0) return undefined;

    try {
      if (promptPending) {
        promptPending = false;
        const known = users.map((user) => user.key).lastIndexOf(lastUserKey);
        const added = known === -1 ? users.slice(-1) : users.slice(known + 1);
        const latest = users[users.length - 1];
        lastUserKey = latest.key;
        if (activeTurn) {
          activeTurn.users.push(...added.map((user) => user.text));
        } else {
          const turnId = ${"`${detectHostName()}-turn-${Date.now()}-${counter++}`"};
          activeTurn = {
            turnId,
            prompt: latest.text,
            anchorKey: latest.key,
            users: added.map((user) => user.text),
            reply: "",
            stopReason: null,
            prepared: getRuntime(ctx).prepareTurn({
              turnId,
              prompt: latest.text,
              transcript: [{ role: "user", content: latest.text }],
            }),
          };
        }
      }
      if (!activeTurn) return undefined;
      const { turnId, anchorKey } = activeTurn;
      const prepared = await activeTurn.prepared;
      trace("runtime.prepareTurn.ok", {
        turnId,
        packId: prepared.packId,
        contextChars: prepared.contextText ? prepared.contextText.length : 0,
      });
      // Keep the block on the message that opened the request, so every model call shares one prefix.
      const anchor = users.find((user) => user.key === anchorKey) ?? users[users.length - 1];
      return {
        messages: [
          ...injectContextIntoLastUserMessage(event.messages.slice(0, anchor.index + 1), prepared.contextText),
          ...event.messages.slice(anchor.index + 1),
        ],
      };
    } catch (error) {
      trace("runtime.prepareTurn.error", {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : null,
      });
      ctx.ui.notify(${"`Crosshead context failed: ${error instanceof Error ? error.message : String(error)}`"}, "warning");
      return undefined;
    }
  });

  pi.on("turn_end", async (event, ctx) => {
    trace("event.turn_end", { cwd: ctx.cwd, activeTurn: Boolean(activeTurn) });
    if (!activeTurn) return;
    activeTurn.stopReason = event.message?.stopReason ?? null;
    const reply = clip(textFromContent(event.message?.content));
    if (reply) activeTurn.reply = reply;
  });

  pi.on("agent_end", async (_event, ctx) => {
    saving = finishTurn(ctx, false);
  });

  // Quitting mid-request never reaches agent_end. Wait here, because OMP exits next.
  pi.on("session_shutdown", async (_event, ctx) => {
    await saving;
    await finishTurn(ctx, true);
  });

`;
