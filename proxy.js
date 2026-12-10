export default {
  async fetch(request) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    if (request.method !== "POST") {
      return new Response("Proxy com Thinking Ativo!", { headers: cors });
    }

    try {
      const auth = request.headers.get("Authorization") || "";
      const apiKey = auth.replace(/^Bearer\s+/i, "").trim();
      const body = await request.json();
      const model = body.model || "gemini-4-hydrogen";
      const isStream = Boolean(body.stream);
      const isGemma = model.toLowerCase().includes("gemma");

      const sys = [];
      const contents = [];

      for (const m of body.messages || []) {
        const text = Array.isArray(m.content)
          ? m.content.map((c) => c.text || "").join("\n")
          : String(m.content || "");
        if (!text.trim()) continue;

        if (m.role === "system") {
          sys.push(text);
        } else {
          const role = m.role === "assistant" ? "model" : "user";
          if (contents.length > 0 && contents[contents.length - 1].role === role) {
            contents[contents.length - 1].parts[0].text += "\n\n" + text;
          } else {
            contents.push({ role, parts: [{ text }] });
          }
        }
      }

      if (sys.length > 0 && isGemma) {
        const prefix = `[System Instructions]\n${sys.join("\n\n")}\n\n`;
        if (contents.length > 0 && contents[0].role === "user") {
          contents[0].parts[0].text = prefix + contents[0].parts[0].text;
        } else {
          contents.unshift({ role: "user", parts: [{ text: prefix }] });
        }
      }

      if (contents.length > 0 && contents[contents.length - 1].role === "model") {
        contents.push({ role: "user", parts: [{ text: "(Continue the scene seamlessly.)" }] });
      }

      const gBody = {
        contents,
        generationConfig: {
          temperature: body.temperature ?? 0.82,
          topP: body.top_p ?? 0.95,
                    thinkingConfig: {
            includeThoughts: true,
            thinkingLevel: "MEDIUM"
          }

        },
        safetySettings: [
          { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
        ]
      };

      if (sys.length > 0 && !isGemma) {
        gBody.systemInstruction = { parts: [{ text: sys.join("\n\n") }] };
      }

      const action = isStream ? "streamGenerateContent?alt=sse&" : "generateContent?";
      const base = "https://" + "generativelanguage." + "googleapis.com";
const endpoint = `/v1beta/models/${model}:${action}`;
const gUrl = base + endpoint + "key=" + apiKey;


      const res = await fetch(gUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(gBody),
      });

      if (!res.ok) {
        const err = await res.text();
        return new Response(err, { status: res.status, headers: cors });
      }

      if (!isStream) {
        const data = await res.json();
        const parts = data.candidates?.[0]?.content?.parts || [];
        let reply = "";
        for (const p of parts) {
          if (p.thought) reply += `<think>\n${p.text}\n</think>\n\n`;
          else if (p.text) reply += p.text;
        }
        return new Response(
          JSON.stringify({
            id: "chatcmpl-" + Date.now(),
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
          }),
          { headers: { ...cors, "Content-Type": "application/json" } }
        );
      }

      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();

      (async () => {
        const reader = res.body.getReader();
        let buffer = "";
        let inThought = false;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";

            for (const line of lines) {
              if (!line.startsWith("data: ")) continue;
              const jsonStr = line.slice(6).trim();
              if (!jsonStr || jsonStr === "[DONE]") continue;
              try {
                const parsed = JSON.parse(jsonStr);
                const parts = parsed.candidates?.[0]?.content?.parts || [];
                for (const p of parts) {
                  let chunkText = "";
                  if (p.thought) {
                    if (!inThought) {
                      chunkText += "<think>\n";
                      inThought = true;
                    }
                    chunkText += p.text || "";
                  } else if (p.text) {
                    if (inThought) {
                      chunkText += "\n</think>\n\n";
                      inThought = false;
                    }
                    chunkText += p.text;
                  }
                  if (chunkText) {
                    const chunk = {
                      id: "chatcmpl-" + Date.now(),
                      object: "chat.completion.chunk",
                      created: Math.floor(Date.now() / 1000),
                      model,
                      choices: [{ index: 0, delta: { content: chunkText }, finish_reason: null }],
                    };
                    await writer.write(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
                  }
                }
              } catch {}
            }
          }
          if (inThought) {
            await writer.write(
              encoder.encode(
                `data: ${JSON.stringify({
                  id: "chatcmpl-" + Date.now(),
                  object: "chat.completion.chunk",
                  created: Math.floor(Date.now() / 1000),
                  model,
                  choices: [{ index: 0, delta: { content: "\n</think>\n\n" }, finish_reason: null }],
                })}\n\n`
              )
            );
          }
          await writer.write(encoder.encode("data: [DONE]\n\n"));
        } finally {
          await writer.close();
        }
      })();

      return new Response(readable, {
        headers: {
          ...cors,
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        },
      });
    } catch (e) {
      return new Response(JSON.stringify({ error: { message: e.message } }), { status: 500, headers: cors });
    }
  },
};
          
