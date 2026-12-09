import { Request, Response, NextFunction } from "express";

import { AppDataSource } from "../data-source";
import { APIKey } from "../entity/APIKey";

export const findOr404 = (
  object: any,
  response: Response,
  next: NextFunction,
): any => {
  const obj = object;
  if (obj) return obj;

  response.status(404).send({ errors: ["Not found"] });
  next();
};

export const getPagination = (
  request: Request,
): { take: number; skip: number } => {
  const limit = Number(request.query.limit || 100);
  const take = Number.isFinite(limit) && limit < 100 ? limit : 100;
  const page = Number.isFinite(Number(request.query.page))
    ? Number(request.query.page)
    : 0;
  return { take, skip: Math.max(0, page) * take };
};

export const checkAuthorization = async (
  request: Request,
): Promise<boolean> => {
  const { authorization } = request.headers;
  const key = (authorization || "").replace("Basic ", "");

  return (
    (await AppDataSource.getRepository(APIKey).count({ where: { key } })) > 0
  );
};

export const isAuthorized = async (
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<boolean> => {
  if (await checkAuthorization(request)) {
    return true;
  }

  response.status(401).send({ errors: ["Not authorized"] });
  next();
  return false;
};
