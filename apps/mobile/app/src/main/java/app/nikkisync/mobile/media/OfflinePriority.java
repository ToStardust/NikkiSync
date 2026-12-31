package app.nikkisync.mobile.media;

import app.nikkisync.mobile.model.Models.AssetSummary;
import app.nikkisync.mobile.model.Models.PairedServer;
import java.util.*;

/** Session-local hints. Only rows in the current thumbnail plan can become work. */
final class OfflinePriority {
    private static final int VISIBLE_LIMIT=64,HISTORY_LIMIT=64;
    static final int BURST=16;
    private record Owner(String id,String fingerprint){
        Owner(PairedServer server){this(server.serverId(),server.tlsFingerprintSha256());}
    }
    private Owner owner;
    private List<String> visible=List.of(),recent=List.of();
    private volatile List<String> order=List.of();

    private void select(Owner next){
        if(!next.equals(owner)){
            owner=next;visible=recent=order=List.of();
        }
    }
    private void publish(){
        var ids=new LinkedHashSet<>(visible);
        ids.addAll(recent);
        order=List.copyOf(ids);
    }
    private void remember(Collection<String> ids){
        var history=new LinkedHashSet<>(ids);
        history.addAll(recent);
        recent=history.stream().limit(HISTORY_LIMIT).toList();
    }
    synchronized void viewport(PairedServer server,List<AssetSummary> rows){
        select(new Owner(server));
        var ids=new LinkedHashSet<String>();
        for(var row:rows){
            if(!row.isVideo())ids.add(row.assetId());
            if(ids.size()==VISIBLE_LIMIT)break;
        }
        var next=List.copyOf(ids);
        if(next.equals(visible))return;
        remember(visible);
        visible=next;
        publish();
    }
    synchronized void open(PairedServer server,AssetSummary row){
        select(new Owner(server));
        if(row.isVideo())return;
        remember(List.of(row.assetId()));
        publish();
    }
    synchronized void forget(PairedServer server,List<String> removed){
        if(!new Owner(server).equals(owner))return;
        var keep=new HashSet<>(order);
        for(String id:removed)keep.remove(id);
        visible=visible.stream().filter(keep::contains).toList();
        recent=recent.stream().filter(keep::contains).toList();
        publish();
    }
    synchronized Pass pass(PairedServer server,List<AssetSummary> rows){
        select(new Owner(server));
        return new Pass(rows,owner);
    }
    /** One background pass. The sequential cursor never rewinds when the viewport changes. */
    final class Pass {
        private final List<AssetSummary> rows;
        private final Owner source;
        private List<String> hints=List.of();
        private int cursor,priority,burst,visited;
        private Map<String,Integer> index;
        private final BitSet taken=new BitSet();

        private Pass(List<AssetSummary> rows,Owner source){this.rows=rows;this.source=source;}
        boolean hasNext(){return visited<rows.size();}
        boolean prioritized(){return !order.isEmpty();}
        AssetSummary next(){
            if(!hasNext())throw new NoSuchElementException();
            var latest=order;
            if(latest!=hints){
                synchronized(OfflinePriority.this){
                    hints=source.equals(owner)?order:List.of();
                }
                priority=0;
            }
            if(priority<hints.size()&&burst<BURST){
                // Build once on the worker, never on a scroll callback or an ordinary cold fill.
                if(index==null){
                    index=new HashMap<>(rows.size()*4/3+1);
                    for(int i=0;i<rows.size();i++)index.put(rows.get(i).assetId(),i);
                }
                while(priority<hints.size()){
                    Integer i=index.get(hints.get(priority++));
                    if(i==null||i<cursor||taken.get(i))continue;
                    taken.set(i);visited++;burst++;
                    return rows.get(i);
                }
            }
            burst=0;
            cursor=taken.nextClearBit(cursor);
            visited++;
            return rows.get(cursor++);
        }
    }
}
