export async function register() {
  // The auto-start scheduler spawns the tools' CLIs, so it only runs in the Node.js server.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startDashboardAutostart } = await import("./lib/autostart");
    startDashboardAutostart();
  }
}
