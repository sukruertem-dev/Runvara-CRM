import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Res, UseGuards } from '@nestjs/common';
import { UserErase, type z } from '@flexa/contracts';
import type { FastifyReply } from 'fastify';
import { TenantGuard } from '../../common/guards';
import { Client, CurrentTenant, type ClientInfo, type TenantRequestContext } from '../../common/request-context';
import { ZodPipe } from '../../common/zod.pipe';
import { UserPrivacyService } from './user-privacy.service';

@Controller('v1')
@UseGuards(TenantGuard)
export class UserPrivacyController {
  constructor(private readonly svc: UserPrivacyService) {}

  @Get('me/data-export')
  async dataExport(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Res({ passthrough: true }) reply: FastifyReply) {
    const data = await this.svc.dataExport(t, c.ip);
    void reply.header('content-disposition', `attachment; filename="flexa-my-data-${new Date().toISOString().slice(0, 10)}.json"`);
    return data;
  }

  @Post('users/:id/erase')
  @HttpCode(200)
  erase(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Param('id', new ParseUUIDPipe()) id: string, @Body(new ZodPipe(UserErase)) body: z.infer<typeof UserErase>) {
    return this.svc.erase(t, id, body, c.ip);
  }
}
