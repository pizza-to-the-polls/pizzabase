import { NextFunction, Request, Response } from "express";
import { IsNull } from "typeorm";
import { Location } from "../entity/Location";
import { Order } from "../entity/Order";
import { Truck } from "../entity/Truck";
import { findOr404, isAuthorized, checkAuthorization } from "./helper";
import { zapSkipReport, zapNewOrder, zapNewTruck } from "../lib/zapier";
import { validateOrder } from "../lib/validator";
import { invokeSocialPost } from "../lib/invoke-social-post";
import {
  seedClipsForOrder,
  seedClipsForRecentlyFedSkip,
} from "../lib/clip-auto";

export class LocationsController {
  private async authorizeAndFindLocation(
    request: Request,
    response: Response,
    next: NextFunction,
  ): Promise<Location | null> {
    if (!(await isAuthorized(request, response, next))) return null;

    return findOr404(
      await Location.fidByIdOrFullAddress(request.params.idOrAddress || ""),
      response,
      next,
    );
  }

  async index(request: Request, _response: Response, _next: NextFunction) {
    const limit = Number(request.query.limit || 100);
    const take = limit < 100 ? limit : 100;
    const skip = Number(request.query.page || 0) * limit;

    const [locations, count] = await Location.findAndCount({ take, skip });

    return {
      results: await Promise.all(
        locations.map(async (loc) => await loc.asJSON()),
      ),
      count,
    };
  }

  async show(request: Request, response: Response, next: NextFunction) {
    const location: Location = await findOr404(
      await Location.fidByIdOrFullAddress(request.params.idOrAddress || ""),
      response,
      next,
    );
    if (!location) return;

    const authorized = await checkAuthorization(request);
    const locJSON = await location.asJSON(authorized);
    const orders = await Order.find({
      where: {
        location: { id: location.id },
        ...(authorized ? {} : { cancelledAt: IsNull() }),
      },
      order: { createdAt: "ASC" },
      relations: { reports: true },
    });
    const trucks = await Truck.find({
      where: { location: { id: location.id } },
      order: { createdAt: "ASC" },
      relations: { reports: true },
    });

    return {
      ...locJSON,
      hasTruck: authorized ? locJSON.hasTruck : await location.hasTruckJSON(),
      // Duplicate-coverage signals (issue #380) so the queue shows the same
      // flags the ZAP_NEW_REPORT webhook carries. Computed live — "approved"
      // means validated (Location.validatedAt).
      locationHasLiveReport: await location.hasLiveReport(),
      locationValidatedRecently: location.isValidatedRecently(),
      reports: await Promise.all(
        (await location.openReports()).map((report) =>
          report.asJSON(authorized),
        ),
      ),
      orders: await Promise.all(
        orders.map(async (order) => ({
          ...order.asJSON(authorized),
          reports: await Promise.all(
            (await order.reports).map((report) => report.asJSON(authorized)),
          ),
        })),
      ),
      trucks: await Promise.all(
        trucks.map(async (truck) => ({
          ...truck.asJSON(),
          reports: await Promise.all(
            (await truck.reports).map((report) => report.asJSON(authorized)),
          ),
        })),
      ),
    };
  }

  async validate(request: Request, response: Response, next: NextFunction) {
    const location: Location = await this.authorizeAndFindLocation(
      request,
      response,
      next,
    );
    if (!location) return;

    await location.validate(request.body?.user);

    return { success: true };
  }

  async skip(request: Request, response: Response, next: NextFunction) {
    const location: Location | null = await this.authorizeAndFindLocation(
      request,
      response,
      next,
    );

    if (!location) return;

    const openReports = await location.openReports();
    await location.skip(request.body?.user);
    for (const report of openReports) {
      await zapSkipReport(report);
    }

    // A skip at a location pizza went to within the last few hours means
    // "we just fed this line", not "this content is bad" — the reports
    // this skip just marked are still clip-worthy, so seed their media
    // now instead of losing it. A no-op (and no seeding) when the
    // location wasn't fed that recently. Only these reports — no
    // scanning for older skips, no backfill. Never throws.
    await seedClipsForRecentlyFedSkip(location, openReports);

    return { success: true };
  }

  async truck(request: Request, response: Response, next: NextFunction) {
    const location: Location | null = await this.authorizeAndFindLocation(
      request,
      response,
      next,
    );

    if (!location) return;

    const truck = await location.assignTruck(
      request.body?.user,
      request.body?.city_state,
    );

    await zapNewTruck(truck);

    return { success: true };
  }

  async order(request: Request, response: Response, next: NextFunction) {
    const location: Location | null = await this.authorizeAndFindLocation(
      request,
      response,
      next,
    );
    if (!location) return;

    const { errors, ...order } = await validateOrder(request.body);

    if (Object.keys(errors).length > 0) {
      response.status(422);
      return { errors };
    }

    const placedOrder = await Order.placeOrder(order, location);
    await zapNewOrder(placedOrder);

    // Awaited, not fire-and-forget: lambda.ts sets
    // callbackWaitsForEmptyEventLoop=false, so the container freezes the
    // moment the response is sent — an un-awaited invoke races the freeze
    // and is silently dropped some of the time.
    await invokeSocialPost(placedOrder.id);

    // Any sent order is clip worthy — seed its media as clips now so they
    // render immediately and the 3-hourly compile run picks them up.
    // Never throws.
    await seedClipsForOrder(placedOrder);

    return { success: true };
  }

  async merge(request: Request, response: Response, next: NextFunction) {
    const location: Location | null = await this.authorizeAndFindLocation(
      request,
      response,
      next,
    );
    if (!location) return;

    const { user, canonicalId } = request.body;

    const canonicalLocation = canonicalId
      ? await Location.findOne({ where: { id: canonicalId } })
      : null;

    if (!canonicalLocation) {
      response.status(422);
      return {
        errors: {
          canonicalId:
            "Whoops! Need a canonicalId of the location this is going to merge into",
        },
      };
    }

    await location.mergeInto(canonicalLocation, user);

    return { success: true };
  }
}
