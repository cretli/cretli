/** Isolated read-only SDK transcript reader. No query or credential output. */
// @ts-ignore optional package: installed only with the Claude SDK harness, so its types may be absent at typecheck time.
import { listSubagents, getSubagentMessages } from '../../optional-packages/claude-agent-sdk/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs';
process.once('message', async ({ sessionId, dir, maxAgents, maxPages, pageSize, knownIds }) => {
  try {
    const ids = [...new Set([...(await listSubagents(sessionId, { dir })), ...knownIds])].slice(0, maxAgents);
    for (const agentId of ids) {
      const messages = [];
      let truncated = false;
      for (let page = 0; page < maxPages; page++) {
        const batch = await getSubagentMessages(sessionId, agentId, { dir, limit: pageSize, offset: page * pageSize });
        messages.push(...batch);
        if (batch.length < pageSize) break;
        if (page === maxPages - 1) truncated = true;
      }
      await new Promise((resolve, reject) => process.send({ agentId, messages, truncated }, (error) => error ? reject(error) : resolve(undefined)));
    }
    process.disconnect();
  } catch { process.exitCode = 1; process.disconnect(); }
});
