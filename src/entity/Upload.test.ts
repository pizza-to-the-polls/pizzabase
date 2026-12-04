import { AppDataSource } from "../data-source";
import { Upload, UploadSource } from "./Upload";
import { Report } from "./Report";
import { Location } from "./Location";
import { NormalAddress } from "../lib/validator";

const ADDRESS: NormalAddress = {
  latitude: 41.79907,
  longitude: -87.58413,
  fullAddress: "5335 S Kimbark Ave Chicago IL 60615",
  address: "5335 S Kimbark Ave",
  city: "Chicago",
  state: "IL",
  zip: "60615",
};

describe("Upload entity", () => {
  it("metadata exposes source, sourcePhone columns and a nullable report relation", () => {
    const metadata = AppDataSource.getMetadata(Upload);
    const columnNames = metadata.columns.map((column) => column.propertyName);

    expect(columnNames).toContain("source");
    expect(columnNames).toContain("sourcePhone");

    // source must be backed by the upload_source enum with a web default
    const sourceColumn = metadata.findColumnWithPropertyName("source");
    expect(sourceColumn?.enumName).toEqual("upload_source");
    expect(sourceColumn?.default).toEqual("web");

    // source_phone is a nullable varchar
    const phoneColumn = metadata.findColumnWithPropertyName("sourcePhone");
    expect(phoneColumn?.isNullable).toBe(true);

    // message_sid is a nullable varchar(64) with an index
    const sidColumn = metadata.findColumnWithPropertyName("messageSid");
    expect(sidColumn).toBeDefined();
    expect(sidColumn!.isNullable).toBe(true);
    expect(sidColumn!.length).toEqual("64");
    expect(String(sidColumn!.type).toLowerCase()).toMatch(
      /varchar|character varying/,
    );
    const sidIndex = metadata.indices.find((idx) =>
      idx.columns.some((column) => column.propertyName === "messageSid"),
    );
    expect(sidIndex).toBeDefined();

    // zap_notified_at is a nullable timestamptz — the announce-once claim
    // for the Zapier media hooks (issue #349); NULL = slot unclaimed.
    const zapColumn = metadata.findColumnWithPropertyName("zapNotifiedAt");
    expect(zapColumn).toBeDefined();
    expect(zapColumn!.isNullable).toBe(true);
    expect(String(zapColumn!.type).toLowerCase()).toContain(
      "timestamp with time zone",
    );

    // report is a nullable ManyToOne joined on report_id
    const relation = metadata.findRelationWithPropertyPath("report");
    expect(relation).toBeDefined();
    expect(relation!.isNullable).toBe(true);
    expect(relation!.onDelete).toEqual("SET NULL");
    expect(relation!.joinColumns.map((jc) => jc.databaseName)).toEqual([
      "report_id",
    ]);

    // location is a nullable (orphan MMS media, issue #341) eager ManyToOne
    // joined on location_id, still indexed
    const locationRelation = metadata.findRelationWithPropertyPath("location");
    expect(locationRelation).toBeDefined();
    expect(locationRelation!.isNullable).toBe(true);
    expect(locationRelation!.isEager).toBe(true);
    expect(locationRelation!.joinColumns.map((jc) => jc.databaseName)).toEqual([
      "location_id",
    ]);
    const locationIndex = metadata.indices.find((idx) =>
      idx.columns.some((column) => column.propertyName === "location"),
    );
    expect(locationIndex).toBeDefined();
  });

  it("does not expose the dead moderation columns (issue #357)", () => {
    const metadata = AppDataSource.getMetadata(Upload);
    const columnNames = metadata.columns.map((column) => column.propertyName);

    // The moderation_status enum column (pending/clean/flagged/rejected) and
    // its never-written moderation_score companion were removed in issue
    // #357: nothing ever wrote a non-`pending` value, `pending` gated
    // nothing, and the perpetual default falsely read as a moderation queue
    // that does not exist. They must never come back.
    expect(columnNames).not.toContain("moderationStatus");
    expect(columnNames).not.toContain("moderationScore");
    expect(
      metadata.findColumnWithPropertyName("moderationStatus"),
    ).toBeUndefined();
    expect(
      metadata.findColumnWithPropertyName("moderationScore"),
    ).toBeUndefined();
  });

  describe("#createFromMms", () => {
    let report: Report;

    beforeEach(async () => {
      const location = await Location.createFromAddress(ADDRESS);
      [report] = await Report.createNewReport(
        "+14255551234",
        "http://twitter.com/mms-test/1",
        ADDRESS,
      );
      expect(report.location.id).toEqual(location.id);
    });

    it("creates an mms upload linked to the report with the report's location", async () => {
      const [upload, isDuplicate] = await Upload.createFromMms(report, {
        fileExt: "jpg",
        fileHash: "mms-hash-1",
        sourcePhone: "+14255551234",
      });

      expect(isDuplicate).toBe(false);
      expect(upload.source).toEqual<UploadSource>("mms");
      expect(upload.ipAddress).toEqual("mms");
      expect(upload.sourcePhone).toEqual("+14255551234");
      expect(upload.mediaStatus).toEqual("processing");
      expect(upload.location!.id).toEqual(report.location.id);
      expect(upload.report!.id).toEqual(report.id);
      expect(upload.rawBucket).toEqual(
        process.env.RAW_UPLOADS_BUCKET || "raw.polls.pizza",
      );
      expect(upload.sightengineScore).toBeNull();

      // Reload with the report relation to verify what actually persisted.
      const loaded = await AppDataSource.getRepository(Upload).findOne({
        where: { id: upload.id },
        relations: { report: true },
      });
      expect(loaded!.source).toEqual("mms");
      expect(loaded!.sourcePhone).toEqual("+14255551234");
      expect(loaded!.report!.id).toEqual(report.id);
      // Announce-once claim starts unclaimed (issue #349).
      expect(loaded!.zapNotifiedAt).toBeNull();
    });

    it("creates an mms upload with null location and null report for orphan senders", async () => {
      const sid = "MM" + "a".repeat(32);
      const [upload, isDuplicate] = await Upload.createFromMms(null, {
        fileExt: "jpg",
        fileHash: "mms-orphan-hash-1",
        sourcePhone: "+15038938626",
        messageSid: sid,
      });

      expect(isDuplicate).toBe(false);
      expect(upload.source).toEqual<UploadSource>("mms");
      expect(upload.ipAddress).toEqual("mms");
      expect(upload.sourcePhone).toEqual("+15038938626");
      expect(upload.mediaStatus).toEqual("processing");
      expect(upload.location).toBeNull();
      expect(upload.report).toBeNull();
      expect(upload.messageSid).toEqual(sid);
      expect(upload.rawBucket).toEqual(
        process.env.RAW_UPLOADS_BUCKET || "raw.polls.pizza",
      );

      // File path uses the city/state-free orphan scheme.
      expect(upload.filePath.startsWith("uploads/mms-")).toBe(true);
      expect(upload.filePath.endsWith(".jpg")).toBe(true);
      expect(upload.filePath).toEqual(upload.filePath.toLowerCase());
      expect(upload.filePath).not.toContain("chicago");
      expect(upload.filePath).toEqual(upload.rawFilePath);

      // Reload with the report relation to verify what actually persisted.
      const loaded = await AppDataSource.getRepository(Upload).findOne({
        where: { id: upload.id },
        relations: { report: true },
      });
      expect(loaded!.location).toBeNull();
      expect(loaded!.report).toBeNull();
      expect(loaded!.sourcePhone).toEqual("+15038938626");
      expect(loaded!.messageSid).toEqual(sid);
    });

    it("keeps the orphan rate limit and dedupe behavior per source phone", async () => {
      const [first, firstDuplicate] = await Upload.createFromMms(null, {
        fileExt: "jpg",
        fileHash: "orphan-dedupe-hash",
        sourcePhone: "+15038938626",
      });
      const [second, secondDuplicate] = await Upload.createFromMms(null, {
        fileExt: "jpg",
        fileHash: "orphan-dedupe-hash",
        sourcePhone: "+15038938626",
      });

      expect(firstDuplicate).toBe(false);
      expect(secondDuplicate).toBe(true);
      expect(second.id).toEqual(first.id);

      // Rate limit counts orphan uploads against the same mms budget.
      for (let i = 0; i < 6; ++i) {
        await Upload.createFromMms(null, {
          fileExt: "jpg",
          fileHash: `orphan-rate-${i}`,
          sourcePhone: "+15038938627",
        });
      }
      await expect(
        Upload.createFromMms(null, {
          fileExt: "jpg",
          fileHash: "orphan-rate-6",
          sourcePhone: "+15038938627",
        }),
      ).rejects.toThrow(
        "Whoops! You've had too many uploads recently - slow your roll",
      );
    });

    it("stores filePath under the uploads/ prefix with a lowercased dashed name", async () => {
      const [upload] = await Upload.createFromMms(report, {
        fileExt: "JPG",
        fileHash: "mms-hash-path",
        sourcePhone: "+14255551234",
      });

      expect(upload.filePath).toEqual(upload.rawFilePath);
      expect(upload.filePath.startsWith("uploads/")).toBe(true);
      expect(upload.filePath.endsWith(".jpg")).toBe(true);
      expect(upload.filePath).toEqual(upload.filePath.toLowerCase());
      expect(upload.filePath).not.toMatch(/\s/);
      expect(upload.filePath).toContain("uploads/chicago-il-");
    });

    it("does not call Location.getOrCreateFromAddress (reuses report.location)", async () => {
      const [upload] = await Upload.createFromMms(report, {
        fileExt: "png",
        fileHash: "mms-hash-loc",
        sourcePhone: "+14255551234",
      });

      const locations = await AppDataSource.getRepository(Location).find();
      expect(locations).toHaveLength(1);
      expect(upload.location!.id).toEqual(locations[0].id);
    });

    it("stores messageSid when provided", async () => {
      const sid = "SM" + "a".repeat(32);
      const [upload, isDuplicate] = await Upload.createFromMms(report, {
        fileExt: "jpg",
        fileHash: "mms-hash-msg-sid",
        sourcePhone: "+14255551234",
        messageSid: sid,
      });

      expect(isDuplicate).toBe(false);
      expect(upload.messageSid).toEqual(sid);

      const loaded = await AppDataSource.getRepository(Upload).findOne({
        where: { id: upload.id },
      });
      expect(loaded!.messageSid).toEqual(sid);
    });

    it("stores null messageSid when not provided (backward compat)", async () => {
      const [upload, isDuplicate] = await Upload.createFromMms(report, {
        fileExt: "jpg",
        fileHash: "mms-hash-no-sid",
        sourcePhone: "+14255551234",
      });

      expect(isDuplicate).toBe(false);
      expect(upload.messageSid).toBeNull();

      const loaded = await AppDataSource.getRepository(Upload).findOne({
        where: { id: upload.id },
      });
      expect(loaded!.messageSid).toBeNull();
    });

    it("stores null messageSid when undefined is explicitly passed", async () => {
      const [upload, isDuplicate] = await Upload.createFromMms(report, {
        fileExt: "jpg",
        fileHash: "mms-hash-undefined-sid",
        sourcePhone: "+14255551234",
        messageSid: undefined,
      });

      expect(isDuplicate).toBe(false);
      expect(upload.messageSid).toBeNull();

      const loaded = await AppDataSource.getRepository(Upload).findOne({
        where: { id: upload.id },
      });
      expect(loaded!.messageSid).toBeNull();
    });

    it("dedupes by fileHash and returns the existing upload", async () => {
      const [first, firstDuplicate] = await Upload.createFromMms(report, {
        fileExt: "jpg",
        fileHash: "same-hash",
        sourcePhone: "+14255551234",
      });
      const [second, secondDuplicate] = await Upload.createFromMms(report, {
        fileExt: "jpg",
        fileHash: "same-hash",
        sourcePhone: "+14255551234",
      });

      expect(firstDuplicate).toBe(false);
      expect(secondDuplicate).toBe(true);
      expect(second.id).toEqual(first.id);

      const count = await AppDataSource.getRepository(Upload).count();
      expect(count).toEqual(1);
    });

    it("rate-limits by sender phone after UPLOAD_MAX mms uploads", async () => {
      for (let i = 0; i < 6; ++i) {
        await Upload.createFromMms(report, {
          fileExt: "jpg",
          fileHash: `rate-hash-${i}`,
          sourcePhone: "+14255551234",
        });
      }

      await expect(
        Upload.createFromMms(report, {
          fileExt: "jpg",
          fileHash: "rate-hash-6",
          sourcePhone: "+14255551234",
        }),
      ).rejects.toThrow(
        "Whoops! You've had too many uploads recently - slow your roll",
      );
    });

    it("isolates rate limits between different sender phones", async () => {
      for (let i = 0; i < 6; ++i) {
        await Upload.createFromMms(report, {
          fileExt: "jpg",
          fileHash: `phone-a-${i}`,
          sourcePhone: "+14255550000",
        });
      }

      const [upload, isDuplicate] = await Upload.createFromMms(report, {
        fileExt: "jpg",
        fileHash: "phone-b-0",
        sourcePhone: "+14255551111",
      });

      expect(isDuplicate).toBe(false);
      expect(upload.sourcePhone).toEqual("+14255551111");
    });

    it("rate limit ignores web uploads and vice versa", async () => {
      // 6 web uploads for one IP (reusing the location from beforeEach; a
      // second createFromAddress would violate the unique full_address).
      const location = report.location;
      await Promise.all(
        Array(6)
          .fill(null)
          .map(async (_, i) => {
            const upload = new Upload();
            upload.ipAddress = "10.0.0.1";
            upload.filePath = `web-${i}.png`;
            upload.location = location;
            upload.fileHash = `web-hash-${i}`;
            await upload.save();
          }),
      );

      // ...must not consume the mms sender's budget.
      const [upload, isDuplicate] = await Upload.createFromMms(report, {
        fileExt: "jpg",
        fileHash: "mms-after-web",
        sourcePhone: "+14255551234",
      });
      expect(isDuplicate).toBe(false);
      expect(upload.source).toEqual("mms");
    });
  });

  describe("web flow regression (#createOrReject defaults)", () => {
    it("web uploads default to source=web with no report or source phone", async () => {
      const [upload] = await Upload.createOrReject("127.0.0.1", {
        fileExt: "jpg",
        fileHash: "web-default-hash",
        normalizedAddress: ADDRESS,
      });

      const loaded = await AppDataSource.getRepository(Upload).findOne({
        where: { id: upload.id },
        relations: { report: true },
      });

      expect(loaded!.source).toEqual("web");
      expect(loaded!.report).toBeNull();
      expect(loaded!.sourcePhone).toBeNull();
      expect(loaded!.ipAddress).toEqual("127.0.0.1");
      expect(loaded!.mediaStatus).toEqual("processing");
    });
  });
});
