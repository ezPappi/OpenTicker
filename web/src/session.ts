// The logged-in user, and per-user keys for browser storage (several people may share a browser).

export interface Me {
    id: number;
    username: string;
    email: string;
    isAdmin: boolean;
    disabled: boolean;
    created: number;
}

let me: Me | null = null;

export const setMe = (u: Me): void => {
    me = u;
};
export const getMe = (): Me => {
    if (!me) throw new Error('not logged in');
    return me;
};
export const lsKey = (name: string): string => `openticker.u${me?.id ?? 0}.${name}`;
