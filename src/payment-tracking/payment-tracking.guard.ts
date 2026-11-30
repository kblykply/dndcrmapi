import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';

type FinanceUser = {
  role?: string;
  originalRole?: string;
  isPreview?: boolean;
  financeReportsEnabled?: boolean;
};

@Injectable()
export class PaymentTrackingGuard implements CanActivate {
  protected allows(user: FinanceUser) {
    return user.role === 'ADMIN' || user.role === 'ACCOUNTING';
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<{
      user?: FinanceUser;
    }>();
    if (!request.user?.role)
      throw new UnauthorizedException('User role not found');
    if (
      !this.allows(request.user) ||
      request.user.originalRole === 'PREVIEW' ||
      request.user.isPreview
    )
      throw new ForbiddenException(
        'Satış takibi yalnız yönetici ve muhasebe hesaplarına açıktır.',
      );
    return true;
  }
}

@Injectable()
export class FinanceReportsGuard extends PaymentTrackingGuard {
  protected allows(user: FinanceUser) {
    return super.allows(user) || (user.role === 'MANAGER' && user.financeReportsEnabled === true);
  }
}
