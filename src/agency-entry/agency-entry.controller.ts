import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AllowAgencyEntry } from '../common/agency-entry-access';
import { JwtAuthGuard } from '../common/jwt-auth.guard';
import { Roles } from '../common/roles.decorator';
import { RolesGuard } from '../common/roles.guard';
import { AgencyEntryService } from './agency-entry.service';
import type { AgencyEntryActor } from './agency-entry.service';
import {
  AgencyCustomersQuery,
  CreateAgencyCustomerDto,
} from './agency-entry.dto';

type Request = { user: AgencyEntryActor };

@Controller('agency-customers')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('AGENCY_ENTRY')
@AllowAgencyEntry()
export class AgencyEntryController {
  constructor(private readonly entry: AgencyEntryService) {}
  @Get('context') context(@Req() req: Request) {
    return this.entry.context(req.user);
  }
  @Get() list(@Req() req: Request, @Query() query: AgencyCustomersQuery) {
    return this.entry.list(req.user, query);
  }
  @Get(':id') detail(@Req() req: Request, @Param('id') id: string) {
    return this.entry.detail(req.user, id);
  }
  @Post() create(@Req() req: Request, @Body() body: CreateAgencyCustomerDto) {
    return this.entry.create(req.user, body);
  }
}
