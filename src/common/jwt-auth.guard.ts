import { Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import type { ExecutionContext } from '@nestjs/common';
import { assertAgencyEntryRoute } from './agency-entry-access';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  handleRequest<TUser = any>(
    err: any,
    user: any,
    info: any,
    context: ExecutionContext,
    status?: any,
  ): TUser {
    const account = super.handleRequest<{ role?: string }>(
      err,
      user,
      info,
      context,
      status,
    );
    assertAgencyEntryRoute(account, context);
    return account as TUser;
  }
}
