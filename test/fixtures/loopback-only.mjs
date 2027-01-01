import { Socket } from "node:net";

const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = (first && typeof first === "object")
    ? first.host
    : typeof first === "number" && typeof args[1] === "string" ? args[1] : undefined;
  const isUnixSocket = typeof first === "string" || first?.path;
  if (!isUnixSocket && host && host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
    throw new Error(`Runner fixture blocked a non-loopback connection to ${host}`);
  }
  return connect.apply(this, args);
};
