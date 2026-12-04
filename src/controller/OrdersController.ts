import { NextFunction, Request, Response } from "express";
import { IsNull } from "typeorm";
import { isAuthorized, findOr404 } from "./helper";
import { Order } from "../entity/Order";
import { validateOrder } from "../lib/validator";
import { zapNewOrder, zapCancelOrderReport } from "../lib/zapier";
import { invokeSocialPost } from "../lib/invoke-social-post";
import { seedClipsForOrder } from "../lib/clip-auto";

export class OrdersController {
  async create(request: Request, response: Response, next: NextFunction) {
    if (!(await isAuthorized(request, response, next))) return null;

    const { errors, normalizedAddress, ...rawOrder } = await validateOrder({
      ...request.body,
      address: request.body?.address || "bad-address",
    });

    if (Object.keys(errors).length > 0) {
      response.status(422);
      return { errors };
    }
    const order = await Order.placeOrderForAddress(rawOrder, normalizedAddress);

    await zapNewOrder(order);

    // Awaited, not fire-and-forget: lambda.ts sets
    // callbackWaitsForEmptyEventLoop=false, so the container freezes the
    // moment the response is sent — an un-awaited invoke races the freeze
    // and is silently dropped some of the time (observed on order 12806).
    await invokeSocialPost(order.id);

    // Any sent order is clip worthy — seed its media as clips now so they
    // render immediately and the 3-hourly compile run picks them up.
    // Never throws.
    await seedClipsForOrder(order);

    return { address: order.location.fullAddress };
  }

  async show(request: Request, response: Response, next: NextFunction) {
    const order: Order = await findOr404(
      await Order.findOne({ where: { id: Number(request.params.id || "") } }),
      response,
      next,
    );
    if (!order) return;

    return {
      ...order.asJSON(),
      location: await order.location.asJSON(),
      reports: await Promise.all(
        (await order.reports).map((report) => report.asJSON()),
      ),
    };
  }

  async delete(request: Request, response: Response, next: NextFunction) {
    if (!(await isAuthorized(request, response, next))) return null;

    const order: Order = await findOr404(
      await Order.findOne({ where: { id: Number(request.params.id || "") } }),
      response,
      next,
    );

    if (!order) return;

    const reports = await order.cancelAndZero(request.body?.user);

    for (const report of reports) {
      await zapCancelOrderReport(report);
    }

    return { success: true };
  }

  async index(request: Request, _response: Response, _next: NextFunction) {
    const limit = Number(request.query.limit || 100);
    const take = limit < 100 ? limit : 100;

    const skip = Number(request.query.page || 0) * take;

    const [orders, count] = await Order.findAndCount({
      where: { cancelledAt: IsNull() },
      relations: { reports: true, location: true },
      order: { createdAt: "DESC" },
      take,
      skip,
    });

    const results = await Promise.all(
      orders.map(async (order) => ({
        ...order.asJSON(),
        location: await order.location.asJSON(),
        reports: await Promise.all(
          (await order.reports).map((report) => report.asJSON()),
        ),
      })),
    );
    return { results, count };
  }
}
