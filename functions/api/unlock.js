import { handle } from "../../lib/delivery.js";
export const onRequest = (context) => handle(context.request, context.env, context);
