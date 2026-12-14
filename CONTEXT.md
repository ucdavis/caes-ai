# CAES AI

CAES AI lets applications choose how much reasoning to request for a chat within the limits of the selected model and the central policy.

## Language

**Turn** covers one user message and the work needed to answer it, including tool calls and follow-up requests. The next user message starts a new turn.

**Session default** is the reasoning effort the application backend selects for a chat. It applies to each **turn** unless the application requests a **one-turn override**.

**Reasoning effort ceiling** is the highest effort a session permits, set by the application backend within the application's registered limit and the central limit. The selected model may support only some efforts at or below that ceiling.

**One-turn override** is a reasoning effort the application's frontend chooses automatically for an entire **turn**, based on the page, question or application state. When the backend permits overrides, the frontend can choose any effort the model supports within the **reasoning effort ceiling**.
