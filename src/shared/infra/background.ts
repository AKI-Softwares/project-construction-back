import { waitUntil } from "@vercel/functions";

// Roda uma tarefa depois da resposta HTTP. Na Vercel, waitUntil mantém a função viva;
// fora dela a promise já está em execução e o catch evita unhandled rejection.
export function runInBackground(task: Promise<unknown>): void {
  const safe = task.catch((err) => {
    console.error("[background] task failed:", err);
  });
  try {
    waitUntil(safe);
  } catch {
    // not running on Vercel: nothing else to do
  }
}
