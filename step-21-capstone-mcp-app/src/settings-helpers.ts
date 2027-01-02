import { getIdentity, type HasAuthInfo, type Identity } from "./identity";

export function asTenant(ctx: HasAuthInfo): Identity {
  return getIdentity(ctx);
}
