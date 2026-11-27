import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
@Injectable()
export class LogoDocumentsGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const user = context.switchToHttp().getRequest<{
      user?: { role?: string; originalRole?: string; isPreview?: boolean };
    }>().user;
    if (
      !user ||
      !['ADMIN', 'ACCOUNTING', 'MANAGER', 'SALES'].includes(user.role ?? '') ||
      user.originalRole === 'PREVIEW' ||
      user.isPreview
    )
      throw new ForbiddenException('Belgelere erişiminiz yok.');
    return true;
  }
}
