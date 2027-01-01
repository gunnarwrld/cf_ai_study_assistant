/**
 * Build HTTP and WebSocket bases from the page that served the UI.
 * HTTPS pages use wss; HTTP pages use ws. The port is kept as given.
 */
export function apiUrls(locationLike) {
  const origin = locationLike.origin;
  const wsOrigin =
    locationLike.protocol === "https:"
      ? origin.replace(/^https:/, "wss:")
      : origin.replace(/^http:/, "ws:");
  return { httpBase: origin, wsOrigin };
}
