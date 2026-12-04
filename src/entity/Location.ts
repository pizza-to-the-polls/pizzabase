import {
  BaseEntity,
  Entity,
  PrimaryGeneratedColumn,
  Column,
  OneToMany,
  ManyToOne,
  Index,
  JoinColumn,
  CreateDateColumn,
  UpdateDateColumn,
  MoreThan,
} from "typeorm";
import { AppDataSource } from "../data-source";
import { Truck } from "./Truck";
import { Report } from "./Report";
import { Order } from "./Order";
import { Upload } from "./Upload";
import { Action } from "./Action";
import { TRUCK_DECAY } from "./constants";
import { NormalAddress } from "../lib/validator";
import { toStateName } from "../lib/states";
import { truckEligibility } from "../lib/trucks";

@Entity({ name: "locations" })
export class Location extends BaseEntity {
  @PrimaryGeneratedColumn()
  id!: number;

  @CreateDateColumn({ name: "created_at" })
  createdAt;

  @UpdateDateColumn({ name: "updated_at" })
  updatedAt;

  @Column({ name: "full_address", unique: true })
  @Index({ unique: true })
  fullAddress!: string;

  @Column()
  lat!: string;

  @Column()
  lng!: string;

  @Column()
  address!: string;

  @Column()
  @Index()
  city!: string;

  @Column()
  @Index()
  state!: string;

  @Column({ length: 5 })
  @Index()
  zip!: string;

  @Column({ nullable: true })
  @Index()
  county: string | null;

  @Column({
    name: "validated_at",
    type: "timestamp with time zone",
    nullable: true,
  })
  validatedAt: Date | null;

  @OneToMany((_type) => Report, (report) => report.location, {
    onDelete: "RESTRICT",
  })
  reports: Promise<Report[]>;

  @OneToMany((_type) => Order, (order) => order.location, {
    onDelete: "RESTRICT",
  })
  orders: Promise<Order[]>;

  @OneToMany((_type) => Truck, (truck) => truck.location, {
    onDelete: "RESTRICT",
  })
  trucks: Promise<Truck[]>;

  @OneToMany((_type) => Upload, (upload) => upload.location, {
    onDelete: "RESTRICT",
  })
  uploads: Promise<Upload[]>;

  @OneToMany((_type) => Location, (loc) => loc.canonicalLocation, {
    onDelete: "RESTRICT",
  })
  childLocations: Promise<Location[]>;

  @ManyToOne((_type) => Location, (loc) => loc.childLocations, {
    onDelete: "RESTRICT",
    lazy: true,
  })
  @JoinColumn({ name: "canonical_id" })
  canonicalLocation: Location | Promise<Location>;

  async activeTruck(): Promise<Truck> {
    return Truck.findOne({
      where: {
        location: { id: this.id },
        createdAt: MoreThan(new Date(Number(new Date()) - TRUCK_DECAY)),
      },
    });
  }
  async hasTruckJSON(): Promise<{ [key: string]: string | boolean } | false> {
    const truck = await this.activeTruck();
    return truck ? truck.asJSON() : false;
  }
  async distributor(): Promise<Report | null> {
    const [openReport] = await Report.openReports(this);
    return (openReport?.canDistribute || 0) > 0 ? openReport : null;
  }
  async hasDistributor(): Promise<boolean> {
    return !!(await this.distributor());
  }

  async asJSON(showPrivate: boolean = false) {
    if (showPrivate) return await this.asJSONPrivate();

    const {
      city,
      state,
      address,
      zip,
      county,
      fullAddress,
      lat,
      lng,
      id,
      validatedAt,
    } = this;

    return {
      city,
      state,
      zip,
      county,
      address,
      fullAddress,
      lat,
      lng,
      id,
      validatedAt,
      stateName: toStateName(state),
    };
  }
  async asJSONPrivate() {
    const canonicalLocation = await this.canonicalLocation;
    return {
      ...(await this.asJSON()),
      canonicalLocation: await canonicalLocation?.asJSON(),
      truckEligible: truckEligibility(this, new Date()),
      hasTruck: await this.hasTruckJSON(),
      pizzaDistributor: (await this.distributor())?.asJSONPrivate() || null,
    };
  }

  async openReports(): Promise<Report[]> {
    return await Report.openReports(this);
  }

  /**
   * Whether another report (excluding the report identified by
   * `excludeReportId`) at this location is currently "live" — no order, no
   * truck, not skipped, created within REPORT_DECAY.
   *
   * Reuses Report.openReports so the query is defined in one place (do not
   * re-implement the OPEN_QUERY filter). Returns `false` when there are no
   * open reports or the only open report is the excluded one.
   */
  async hasLiveReport(excludeReportId?: number): Promise<boolean> {
    const reports = await Report.openReports(this);
    if (reports.length === 0) return false;
    if (excludeReportId === undefined) return true;
    return reports.some((r) => r.id !== excludeReportId);
  }

  /**
   * Whether this location's `validatedAt` is within the last 60 minutes.
   *
   * "Approved" === validated (see Location.validatedAt — set whenever a
   * trusted submission auto-validates, an order is placed, or a volunteer
   * validates/skips-with-truck). The 60-minute window is chosen to cover
   * common volunteer shift lengths: if a location was validated within the
   * last hour, the notification can tell volunteers "may already be
   * covered" before anyone sends pizza.
   */
  isValidatedRecently(): boolean {
    if (!this.validatedAt) return false;
    const SIXTY_MINUTES_MS = 60 * 60 * 1000;
    return Date.now() - this.validatedAt.getTime() < SIXTY_MINUTES_MS;
  }

  async validate(validatedBy?: string): Promise<void> {
    this.validatedAt = new Date();

    await this.save();
    await Action.log(this, "validated", validatedBy);
  }

  async skip(skippedBy?: string): Promise<void> {
    await Report.updateOpen(this, { skippedAt: new Date() });

    await Action.log(this, "skipped", skippedBy);
  }

  async assignTruck(assignedBy?: string, identifier?: string): Promise<Truck> {
    const truck = await Truck.createForLocation(this, identifier);
    await Report.updateOpen(this, { truck });

    await this.validate(assignedBy);
    await Action.log(this, "assigned truck", assignedBy);

    return truck;
  }

  async mergeInto(
    canonicalLocation: Location,
    mergedBy: string,
  ): Promise<void> {
    const query = { location: { id: this.id } };
    const relations = [Report, Order, Truck];

    for (const Relation of relations) {
      const repo = AppDataSource.getRepository(Relation);
      if ((await repo.countBy(query)) > 0) {
        await repo
          .createQueryBuilder()
          .update(Relation)
          .where(query)
          .set({ location: canonicalLocation })
          .execute();
      }
    }

    this.canonicalLocation = canonicalLocation;
    this.validatedAt = null;
    await this.save();
    await Action.log(this, `merged into ${canonicalLocation.id}`, mergedBy);
    await Action.log(canonicalLocation, `absorbed ${this.id}`, mergedBy);
  }

  /**
   * Resolve a location from a numeric id or its fullAddress (BUG-017):
   * a string of digits only (after trimming) is treated as a numeric id;
   * anything else (including uppercase-only strings like Retool placeholder
   * text) is treated as a fullAddress. Never calls Number() on a
   * non-numeric string, so NaN ids can never reach the query.
   */
  static async fidByIdOrFullAddress(
    idOrAddress: string,
  ): Promise<Location | null> {
    const trimmed = idOrAddress.trim();
    return this.findOne({
      where: /^\d+$/.test(trimmed)
        ? { id: Number(trimmed) }
        : { fullAddress: idOrAddress.replace(/\+|\%20/g, " ") },
    });
  }

  static async createFromAddress(
    normalAddress: NormalAddress,
  ): Promise<Location> {
    const {
      fullAddress,
      address,
      city,
      state,
      zip,
      county,
      latitude,
      longitude,
    } = normalAddress;

    const location = new this();

    location.fullAddress = fullAddress;
    location.address = address;
    location.zip = zip;
    location.city = city;
    location.state = state;
    location.county = county || null;
    location.lat = `${latitude}`;
    location.lng = `${longitude}`;

    await location.save();

    return location;
  }
  static async getOrCreateFromAddress(
    normalAddress: NormalAddress,
  ): Promise<[Location, boolean]> {
    const { fullAddress } = normalAddress;
    const exists = await this.findOne({
      relations: { canonicalLocation: true },
      where: { fullAddress },
    });

    if (exists) {
      return [(await exists.canonicalLocation) || exists, false];
    }

    const location = await this.createFromAddress(normalAddress);

    return [location, true];
  }
}
