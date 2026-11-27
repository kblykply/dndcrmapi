import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';

// Refreshing the shared read model does not grant access to the finance portfolio.
@Injectable()
export class FinanceSyncGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const { user } = context.switchToHttp().getRequest<{
      user?: { role?: string; originalRole?: string; isPreview?: boolean };
    }>();
    if (!user?.role) throw new UnauthorizedException('User role not found');
    if (
      !['ADMIN', 'ACCOUNTING', 'MANAGER', 'SALES'].includes(user.role) ||
      user.originalRole === 'PREVIEW' ||
      user.isPreview
    )
      throw new ForbiddenException('Bu hesap Logo aktarımı başlatamaz.');
    return true;
  }
}
