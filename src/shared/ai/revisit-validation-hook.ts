// Ponte entre o módulo visit e o módulo revisit-validation: módulos não se importam diretamente.
export interface RevisitValidationHook {
  /** Throws 400 if the item has no revisit photo. Runs BEFORE the item is updated. */
  beforeMarkOk(visitItemId: number): Promise<void>;
  /** Creates the PENDING_AI validation and schedules the analysis. Runs AFTER the item is OK. */
  afterMarkOk(input: {
    visitItemId: number;
    checklistItemId: number;
    parentVisitId: number;
    companyId: number;
  }): Promise<void>;
  /** Throws 409 if the validation is already approved. Runs BEFORE changing/reverting the item. */
  beforeRevert(visitItemId: number): Promise<void>;
  /** Removes the pending/rejected validation. Runs AFTER the item changed/reverted. */
  afterRevert(visitItemId: number): Promise<void>;
}

let current: RevisitValidationHook | null = null;

export function registerRevisitValidationHook(hook: RevisitValidationHook): void {
  current = hook;
}

export function getRevisitValidationHook(): RevisitValidationHook {
  if (!current) throw new Error("RevisitValidationHook is not registered.");
  return current;
}
