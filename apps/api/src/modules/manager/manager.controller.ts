import { Body, Controller, Get, HttpCode, Post, Query, UseGuards } from '@nestjs/common';
import { HandoverListQuery, HandoverRequest, LeaderboardQuery, ManagerPeriodQuery, ReassignPreviewQuery, ReassignRequest, TeamActivityQuery, type z } from '@flexa/contracts';
import { TenantGuard } from '../../common/guards';
import { Client, CurrentTenant, type ClientInfo, type TenantRequestContext } from '../../common/request-context';
import { ZodPipe } from '../../common/zod.pipe';
import { TeamActivityService } from './activity.service';
import { ManagerBoardService } from './board.service';
import { LeaderboardService } from './leaderboard.service';
import { ReassignService } from './reassign.service';

// P11c routes (docs/p11-plan.md §16–21). `/v1/manager` belongs to the core module (the board works without sales
// modules); `/v1/leaderboard` to sales_tracking.

@Controller('v1/manager')
@UseGuards(TenantGuard)
export class ManagerController {
  constructor(private readonly board: ManagerBoardService, private readonly reassign: ReassignService, private readonly activity: TeamActivityService) {}

  @Get('board')
  get(@CurrentTenant() t: TenantRequestContext, @Query(new ZodPipe(ManagerPeriodQuery)) q: z.output<typeof ManagerPeriodQuery>) {
    return this.board.board(t, q.period);
  }

  @Get('activity')
  team(@CurrentTenant() t: TenantRequestContext, @Query(new ZodPipe(TeamActivityQuery)) q: z.output<typeof TeamActivityQuery>) {
    return this.activity.activity(t, q);
  }

  @Get('reassignments/preview')
  preview(@CurrentTenant() t: TenantRequestContext, @Query(new ZodPipe(ReassignPreviewQuery)) q: z.output<typeof ReassignPreviewQuery>) {
    return this.reassign.preview(t, q.from);
  }

  @Post('reassignments')
  @HttpCode(200)
  move(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Body(new ZodPipe(ReassignRequest)) body: z.output<typeof ReassignRequest>) {
    return this.reassign.reassign(t, body, c.ip);
  }

  @Post('handovers')
  handover(@CurrentTenant() t: TenantRequestContext, @Client() c: ClientInfo, @Body(new ZodPipe(HandoverRequest)) body: z.output<typeof HandoverRequest>) {
    return this.reassign.handover(t, body, c.ip);
  }

  @Get('handovers')
  handovers(@CurrentTenant() t: TenantRequestContext, @Query(new ZodPipe(HandoverListQuery)) q: z.output<typeof HandoverListQuery>) {
    return this.reassign.listHandovers(t, q.userId);
  }
}

@Controller('v1/leaderboard')
@UseGuards(TenantGuard)
export class LeaderboardController {
  constructor(private readonly leaderboard: LeaderboardService) {}

  @Get()
  get(@CurrentTenant() t: TenantRequestContext, @Query(new ZodPipe(LeaderboardQuery)) q: z.output<typeof LeaderboardQuery>) {
    return this.leaderboard.get(t, q);
  }
}
