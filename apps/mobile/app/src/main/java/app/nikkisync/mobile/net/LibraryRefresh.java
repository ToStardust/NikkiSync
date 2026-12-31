package app.nikkisync.mobile.net;

/** Main-thread state for one connection. Hints wake up the feed, never advance its cursor. */
public final class LibraryRefresh {
    private long pending;
    private boolean checking;

    public void observe(long revision){pending=Math.max(pending,revision);}
    public boolean needsCheck(long applied){return pending>applied;}
    public void beginSnapshot(){pending=0;}
    public boolean beginFeed(){
        if(checking)return false;
        checking=true;
        pending=0;
        return true;
    }
    public void finishFeed(){checking=false;}
}
