import { ForbiddenException, SetMetadata } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';

const KEY = 'agency-entry-access';
export const AllowAgencyEntry = () => SetMetadata(KEY, true);

// Default deny, including controllers without @Roles and endpoints protected only by JWT.
export function assertAgencyEntryRoute(
  user: { role?: string },
  context: ExecutionContext,
) {
  if (
    user.role === 'AGENCY_ENTRY' &&
    !(
      Reflect.getMetadata(KEY, context.getHandler()) ||
      Reflect.getMetadata(KEY, context.getClass())
    )
  )
    throw new ForbiddenException(
      'This account can only add and view its own agency customers.',
    );
}
